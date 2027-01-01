import * as v from "valibot";
import {
  PQ_REVIEW,
  PQ_SUITE,
  type MigrationWorkspace,
  type MigrationPeer,
  migrationPeerSchema,
} from "./device-auth";
import {
  keyHistoryDigestSchema,
  keyHistorySegmentSchema,
  type KeyHistorySegment,
  MAX_LEGACY_KEYS,
} from "./key-history";
import { b64, credentialIdSchema, type Envelope, envelopeSchema, idSchema } from "./primitives";
import { checkedObject, hasValidPreviousKeyVersions } from "./validation";

export const kdfSchema = checkedObject({
  algorithm: v.literal("argon2id"),
  salt: b64,
  memory: v.literal(65536),
  iterations: v.literal(3),
  parallelism: v.literal(1),
});
const wrappedVaultSchema = checkedObject({
  keyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  master: envelopeSchema,
  recovery: envelopeSchema,
});
const keyEnvelopeSchema = checkedObject({
  ...envelopeSchema.pipe[1].entries,
  data: v.pipe(b64, v.length(64)),
});
const legacyRecoverySchema = v.pipe(
  v.array(
    checkedObject({
      keyVersion: wrappedVaultSchema.pipe[1].entries.keyVersion,
      recovery: keyEnvelopeSchema,
    }),
  ),
  v.minLength(1),
  v.maxLength(MAX_LEGACY_KEYS),
  v.check((keys) =>
    keys.every(({ keyVersion }, index) => index === 0 || keyVersion > keys[index - 1].keyVersion),
  ),
);
function matchesLegacyVersions(
  history: KeyHistorySegment,
  legacyRecovery: v.InferOutput<typeof legacyRecoverySchema>,
) {
  return (
    history.keyVersions.length === legacyRecovery.length &&
    legacyRecovery.every((entry, index) => entry.keyVersion === history.keyVersions[index])
  );
}
export const vaultKeySchema = v.pipe(
  checkedObject({
    ...wrappedVaultSchema.pipe[1].entries,
    id: idSchema, // Retain retired vault keys so existing encrypted backups remain recoverable.
    kind: v.picklist(["notes", "passwords"]),
    previous: v.optional(v.pipe(v.array(wrappedVaultSchema), v.maxLength(100)), () => []),
    history: v.optional(keyHistorySegmentSchema),
    legacyRecovery: v.optional(legacyRecoverySchema),
  }),
  v.check((vault) => hasValidPreviousKeyVersions(vault)),
  v.check(
    ({ id, keyVersion, previous, history }) =>
      !history ||
      (previous.length === 0 &&
        history.kind === "personal" &&
        history.vaultId === id &&
        history.head.keyVersion === keyVersion),
  ),
  v.check(({ keyVersion, history, legacyRecovery }) => {
    if (!history) return !legacyRecovery;
    const last = legacyRecovery?.at(-1);
    if (!legacyRecovery || !last) return false;
    return (
      last.keyVersion < keyVersion &&
      (history.previous !== null || matchesLegacyVersions(history, legacyRecovery))
    );
  }),
);
const passkeyAccessSchema = checkedObject({
  v: v.literal(1),
  keyVersion: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
  recoveryVersion: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
  recovery: keyEnvelopeSchema,
  credentials: v.pipe(
    v.array(checkedObject({ id: credentialIdSchema, key: keyEnvelopeSchema })),
    v.maxLength(16),
    v.check((entries) => new Set(entries.map(({ id }) => id)).size === entries.length),
  ),
});
export const keyBundleSchema = v.pipe(
  checkedObject({
    v: v.literal(1),
    id: idSchema,
    kdf: v.nullable(kdfSchema),
    vaults: v.pipe(v.array(vaultKeySchema), v.minLength(1), v.maxLength(2)),
    passkeyAccess: v.optional(passkeyAccessSchema),
  }),
  v.check(
    (b) =>
      (b.kdf === null) === Boolean(b.passkeyAccess) &&
      b.vaults.some((vault) => vault.kind === "notes") &&
      new Set(b.vaults.map((vault) => vault.kind)).size === b.vaults.length &&
      new Set(b.vaults.map((vault) => vault.id)).size === b.vaults.length,
  ),
);
export type KeyBundle = v.InferOutput<typeof keyBundleSchema>;
function sameRecoveryEnvelope(previous: Envelope, next?: Envelope) {
  return next?.iv === previous.iv && next.data === previous.data;
}
export function preservesPasskeyAccess(previous: KeyBundle, next: KeyBundle) {
  const access = previous.passkeyAccess;
  if (!access) return true;
  const updated = next.passkeyAccess;
  if (!updated) return false;
  const prevVersion = access.keyVersion ?? 1;
  const nextVersion = updated.keyVersion ?? 1;
  if (nextVersion === prevVersion + 1) return true;
  if (nextVersion !== prevVersion || updated.recoveryVersion !== access.recoveryVersion) {
    return false;
  }
  if (!sameRecoveryEnvelope(access.recovery, updated.recovery)) return false;
  return access.credentials.every(({ id, key }) =>
    sameRecoveryEnvelope(key, updated.credentials.find((entry) => entry.id === id)?.key),
  );
}
export const ownerRecoverySchema = checkedObject({
  workspaceId: idSchema,
  keyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(2)),
  recoveryVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  checkpointDigest: keyHistoryDigestSchema,
  wrappedKey: keyEnvelopeSchema,
});
export type OwnerRecoveryWrap = v.InferOutput<typeof ownerRecoverySchema>;

export function ownerRecoveryTranscript(ownerId: string, wrap: OwnerRecoveryWrap) {
  return JSON.stringify([
    "veylo",
    1,
    "workspace-recovery-wrap",
    ownerId,
    v.parse(ownerRecoverySchema, wrap),
  ]);
}

export function recoveryChangeTranscript(input: {
  userId: string;
  deviceId: string;
  baseVersion: number;
  bundle: KeyBundle;
  recoveryPublicKey: string;
  workspaceRecovery?: OwnerRecoveryWrap[];
  migrationDisplayName?: { previous: Envelope; next: Envelope };
  migrationWorkspaces?: MigrationWorkspace[];
  migrationPeers?: MigrationPeer[];
  migration?: { signPublicKey: string; encryptPublicKey: string };
}): string {
  return JSON.stringify([
    "veylo",
    PQ_REVIEW ? PQ_SUITE : 1,
    "change-recovery",
    input.userId,
    input.deviceId,
    input.baseVersion,
    v.parse(keyBundleSchema, input.bundle),
    input.recoveryPublicKey,
    ...(input.workspaceRecovery?.length
      ? ["workspace-recovery", v.parse(v.array(ownerRecoverySchema), input.workspaceRecovery)]
      : []),
    ...(input.migrationDisplayName
      ? [
          "migrate-display-name",
          input.migrationDisplayName.previous.iv,
          input.migrationDisplayName.previous.data,
          input.migrationDisplayName.next.iv,
          input.migrationDisplayName.next.data,
        ]
      : []),
    ...(input.migrationWorkspaces?.length
      ? [
          "migrate-workspaces",
          input.migrationWorkspaces.map((row) => [
            row.id,
            row.keyVersion,
            row.checkpointDigest ?? null,
          ]),
        ]
      : []),
    ...(input.migrationPeers?.length
      ? ["migration-peers", v.parse(v.array(migrationPeerSchema), input.migrationPeers)]
      : []),
    ...(input.migration
      ? ["migrate-device-v2", input.migration.signPublicKey, input.migration.encryptPublicKey]
      : []),
  ]);
}

function generations(bundle: KeyBundle) {
  const access = bundle.passkeyAccess;
  return {
    access: access?.keyVersion ?? 1,
    recovery: access?.recoveryVersion ?? 1,
  };
}

function recoveryAdvances(previous: KeyBundle, next: KeyBundle) {
  const before = generations(previous);
  const after = generations(next);
  const advances = after.recovery - before.recovery;
  const accessAdvances = after.access - before.access;
  if (advances < 0 || advances > accessAdvances) return null;
  if (
    advances &&
    previous.passkeyAccess &&
    sameRecoveryEnvelope(previous.passkeyAccess.recovery, next.passkeyAccess?.recovery)
  ) {
    return null;
  }
  return advances;
}

function preservesVaultRecovery(
  vault: KeyBundle["vaults"][number],
  updated: KeyBundle["vaults"][number],
  advances: number,
) {
  if (vault.kind === "notes" && updated.keyVersion - vault.keyVersion < advances) return false;
  if (advances && sameRecoveryEnvelope(vault.recovery, updated.recovery)) return false;
  if (vault.history) return preservesHistory(vault, updated, advances > 0);
  const history = new Map(
    (updated.legacyRecovery ?? updated.previous).map((key) => [key.keyVersion, key.recovery]),
  );
  if (updated.keyVersion === vault.keyVersion) history.set(updated.keyVersion, updated.recovery);
  return [...vault.previous, vault].every(({ keyVersion, recovery }) => {
    const current = history.get(keyVersion);
    return current && sameRecoveryEnvelope(recovery, current) === (advances === 0);
  });
}

export function preservesRecoveryKeys(previous: KeyBundle, next: KeyBundle) {
  const advances = recoveryAdvances(previous, next);
  if (advances === null) return false;
  if (next.vaults.length !== previous.vaults.length) return false;
  if (new Set(next.vaults.map((vault) => vault.id)).size !== next.vaults.length) return false;
  return previous.vaults.every((vault) => {
    const updated = next.vaults.find((entry) => entry.id === vault.id && entry.kind === vault.kind);
    return (
      !!updated &&
      updated.keyVersion >= vault.keyVersion &&
      hasValidPreviousKeyVersions(updated) &&
      preservesVaultRecovery(vault, updated, advances)
    );
  });
}

function preservesHistory(
  vault: KeyBundle["vaults"][number],
  updated: KeyBundle["vaults"][number],
  reissued: boolean,
) {
  if (
    !vault.history ||
    !updated.history ||
    !sameLegacyRecovery(vault.legacyRecovery, updated.legacyRecovery, reissued)
  ) {
    return false;
  }
  if (updated.keyVersion === vault.keyVersion) {
    return (
      JSON.stringify(vault.history) === JSON.stringify(updated.history) &&
      sameRecoveryEnvelope(vault.recovery, updated.recovery) !== reissued
    );
  }
  if (updated.keyVersion === vault.keyVersion + 1) {
    return updated.history.previous?.digest === vault.history.head.digest;
  }
  // A skipped advance must be checked against the authenticated archive before activation.
  return true;
}

function sameLegacyRecovery(
  previous: v.InferOutput<typeof legacyRecoverySchema> | undefined,
  next: v.InferOutput<typeof legacyRecoverySchema> | undefined,
  reissued: boolean,
) {
  if (!previous || !next || previous.length !== next.length) return false;
  return previous.every(
    ({ keyVersion, recovery }, index) =>
      keyVersion === next[index].keyVersion &&
      sameRecoveryEnvelope(recovery, next[index].recovery) !== reissued,
  );
}
