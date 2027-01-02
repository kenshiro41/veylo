import * as v from "valibot";
import { pqNotesKey } from "@/application/sync/pq-notes.client";
import { api } from "@veylo/api-client";
import {
  type DeviceKeyPair,
  generateDeviceKeyPair,
  signLegacyAuthentication,
  computeDeviceFingerprint,
  verifyDeviceGrantSignature,
  unwrapVaultAccessKeyForDevice,
  encode,
} from "@veylo/crypto";
import {
  type DeviceProof,
  migrationPeerSchema,
  type MigrationPeer,
  type KeyBundle,
  type DeviceKeyGrant,
  PQ_REVIEW,
  type Session,
} from "@veylo/shared";
import { type LocalStore, accountStoreExists, createAccountStore } from "@veylo/storage";
import {
  buildDeviceProof,
  claimDeviceGrant,
  commitDeviceIdentity,
  isStoredIdentity,
  loadDeviceIdentity,
} from "./device-identity.client";
import {
  peerCommitSchema,
  peerCommitKey,
  responsesKey,
  applyPinChanges,
  preparePinChanges,
  verifyPeerGrant,
} from "./migration-peers.client";
const MIGRATION_COMMIT = "pqCommit";

export function buildReauthProof(pair: DeviceKeyPair, challenge: string) {
  return PQ_REVIEW && pair.signPrivateKey.algorithm.name === "ECDSA"
    ? signLegacyAuthentication(pair, challenge, "reauth")
    : buildDeviceProof(pair, "reauth", challenge);
}

export async function buildLoginProof(
  pair: DeviceKeyPair,
  challenge: string,
  store?: LocalStore | null,
  userId?: string,
): Promise<DeviceProof & { stagedProof?: DeviceProof }> {
  if (!PQ_REVIEW) {
    return buildDeviceProof(pair, "login", challenge);
  }
  const proof =
    pair.signPrivateKey.algorithm.name === "ECDSA"
      ? await signLegacyAuthentication(pair, challenge, "login")
      : await buildDeviceProof(pair, "login", challenge);
  const db = store ?? (await existingAccount(userId));
  if (!db) return proof;
  try {
    const staged = (await db.meta.get(PENDING_PQ))?.value;
    if (
      isStoredIdentity(staged) &&
      staged.deviceId === pair.deviceId &&
      ((await db.meta.get(MIGRATION_COMMIT)) || (await db.meta.get(peerCommitKey)))
    ) {
      return { ...proof, stagedProof: await buildDeviceProof(staged, "login", challenge) };
    }
    return proof;
  } finally {
    if (!store) db.close();
  }
}

async function existingAccount(userId?: string) {
  if (userId && (await accountStoreExists(userId))) return createAccountStore(userId);
}

export async function confirmLoginBinding(session: Session) {
  const current = await api.v1.me();
  if (current.userId !== session.userId || current.deviceId !== session.deviceId) {
    throw new Error("アカウントが変更されました");
  }
  return current;
}

const PENDING_PQ = "pendingPqIdentity";

export async function stagePqIdentity(store: LocalStore, previous: DeviceKeyPair) {
  if (!PQ_REVIEW) {
    throw new Error("移行対象の端末鍵ではありません");
  }
  const next = await generateDeviceKeyPair(previous.deviceId);
  return store.transaction("rw", store.meta, async () => {
    if ((await loadDeviceIdentity(store))?.fingerprint !== previous.fingerprint) {
      throw new Error("端末が変更されました");
    }
    const staged = (await store.meta.get(PENDING_PQ))?.value;
    if (isStoredIdentity(staged) && staged.deviceId === previous.deviceId) return staged;
    await store.meta.put({ key: PENDING_PQ, value: next });
    return next;
  });
}

export async function needsPqSuiteMigration(identity: DeviceKeyPair) {
  return (
    PQ_REVIEW &&
    (identity.signPrivateKey.algorithm.name === "ECDSA" ||
      (await api.v1.keys.get()).minimumSuite === 1)
  );
}

async function migrationDigest(bundle: KeyBundle) {
  return encode(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(bundle))),
    ),
  );
}

const commitSchema = v.object({
  previous: v.string(),
  next: v.string(),
  digest: v.string(),
  userId: v.string(),
  peers: v.optional(v.array(migrationPeerSchema), []),
  signature: v.string(),
  version: v.number(),
});

export async function recordPqDispatch(
  store: LocalStore,
  previous: DeviceKeyPair,
  identity: DeviceKeyPair,
  data: {
    bundle: KeyBundle;
    grant: DeviceKeyGrant;
    peers?: MigrationPeer[];
    vakBytes: Uint8Array;
    version: number;
  },
) {
  const { grant, bundle, vakBytes, version } = data;
  if (
    identity.fingerprint !==
    (await computeDeviceFingerprint(
      identity.deviceId,
      identity.signPublicKey,
      identity.encryptPublicKey,
    ))
  ) {
    throw new Error("移行対象の鍵が変更されました");
  }
  const recovered = await unwrapVaultAccessKeyForDevice({
    grant,
    userId: bundle.id,
    approverPublicKey: identity.signPublicKey,
    targetDevice: identity,
    expectedAccessKeyVersion: bundle.passkeyAccess?.keyVersion,
  });
  try {
    if (!recovered.every((b, i) => b === vakBytes[i])) {
      throw new Error("自己配布鍵を検証できません");
    }
  } finally {
    recovered.fill(0);
  }
  const digest = await migrationDigest(bundle);
  await store.transaction("rw", store.meta, async () => {
    const staged = (await store.meta.get(PENDING_PQ))?.value;
    if (
      !isStoredIdentity(staged) ||
      staged.fingerprint !== identity.fingerprint ||
      (await loadDeviceIdentity(store))?.fingerprint !== previous.fingerprint
    ) {
      throw new Error("移行対象の鍵が変更されました");
    }
    await store.meta.put({
      key: MIGRATION_COMMIT,
      value: {
        previous: previous.fingerprint,
        next: identity.fingerprint,
        signature: grant.signature,
        digest,
        userId: bundle.id,
        peers: data.peers,
        version,
      },
    });
  });
}

// Keep the original identity until the locally verified self grant and bundle are both readable.
export async function reconcilePqIdentity(
  store: LocalStore,
  deviceId: string,
  fingerprint?: string | null,
) {
  if (!PQ_REVIEW || !fingerprint) return;
  const staged = (await store.meta.get(PENDING_PQ))?.value;
  if (
    !isStoredIdentity(staged) ||
    staged.deviceId !== deviceId ||
    staged.fingerprint !== fingerprint
  ) {
    return;
  }
  const own = v.parse(v.optional(commitSchema), (await store.meta.get(MIGRATION_COMMIT))?.value);
  const peer = v.parse(v.optional(peerCommitSchema), (await store.meta.get(peerCommitKey))?.value);
  const commit =
    own && peer
      ? (await claimDeviceGrant(staged)).grant.approverDeviceId === deviceId
        ? own
        : peer
      : (own ?? peer);
  if (!commit) return;
  const self = "signature" in commit;
  const notes = self
    ? await verifyPublishedMigration(staged, commit)
    : await verifyPeerGrant(store, staged, commit);
  const changes = await preparePinChanges(
    self ? commit.peers : [commit.coordinator],
    self ? [] : commit.peers,
  );
  return store.transaction("rw", store.meta, async () => {
    const current = await loadDeviceIdentity(store);
    if (current?.deviceId !== deviceId || current.fingerprint !== commit.previous) return;
    const latest = (await store.meta.get(self ? MIGRATION_COMMIT : peerCommitKey))?.value;
    if (
      self
        ? v.parse(commitSchema, latest).signature !== commit.signature
        : JSON.stringify(v.parse(peerCommitSchema, latest)) !== JSON.stringify(commit)
    ) {
      throw new Error("移行対象の鍵が変更されました");
    }
    await applyPinChanges(store, commit.userId, deviceId, changes);
    await store.meta.put({
      key: `previous-fingerprint:${staged.fingerprint}`,
      value: commit.previous,
    });
    await commitDeviceIdentity(store, staged);
    await store.meta.put({ key: pqNotesKey(notes.id), value: notes.keyVersion });
    await store.meta.bulkDelete([PENDING_PQ, MIGRATION_COMMIT, peerCommitKey, responsesKey]);
    return { previous: commit.previous, next: commit.next };
  });
}

async function verifyPublishedMigration(
  staged: DeviceKeyPair,
  commit: v.InferOutput<typeof commitSchema>,
) {
  const remote = await api.v1.keys.get();
  if (
    commit.next !== staged.fingerprint ||
    remote.version < commit.version ||
    (await migrationDigest(remote.bundle)) !== commit.digest
  ) {
    throw new Error("移行後の鍵束を確認できません");
  }
  const { grant } = await claimDeviceGrant(staged, remote.bundle.passkeyAccess?.keyVersion);
  if (
    grant.signature !== commit.signature ||
    !(await verifyDeviceGrantSignature({
      grant,
      userId: remote.bundle.id,
      approverPublicKey: staged.signPublicKey,
      targetSignPublicKey: staged.signPublicKey,
      targetEncryptPublicKey: staged.encryptPublicKey,
    }))
  ) {
    throw new Error("移行後の自己配布鍵を確認できません");
  }
  const notes = remote.bundle.vaults.find((vault) => vault.kind === "notes");
  if (!notes) throw new Error("移行対象の保管庫が見つかりません");
  return notes;
}
