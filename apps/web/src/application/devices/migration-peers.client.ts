import * as v from "valibot";
import { openPersonalHistory } from "@/application/account/personal-history.client";
import { api } from "@veylo/api-client";
import {
  type DeviceKeyPair,
  signMigrationPeer,
  verifyMigrationPeer,
  computeDeviceFingerprint,
  unlockWithAccessKey,
  unwrapVaultAccessKeyForDevice,
} from "@veylo/crypto";
import { migrationPeerSchema, type MigrationPeer, requireValue } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";
import { claimDeviceGrant, loadDeviceIdentity } from "./device-identity.client";
import {
  devicePin,
  loadDeviceTrust,
  writeDeviceTrust,
  type DevicePin,
} from "./device-trust.client";

export const peerCommitKey = "pqPeerCommit";
export const responsesKey = "pqResponses";
const invalid = "移行コードの期限、端末の照合状態、鍵の世代を確認してください";
const responsesSchema = v.optional(v.array(migrationPeerSchema), []);
export const peerCommitSchema = v.object({
  userId: v.string(),
  baseVersion: v.number(),
  accessVersion: v.number(),
  previous: v.string(),
  next: v.string(),
  coordinator: migrationPeerSchema,
  peers: responsesSchema,
});

function matches(pin: DevicePin, card: MigrationPeer) {
  return (
    pin.id === card.deviceId &&
    pin.signPublicKey === card.previousSignPublicKey &&
    pin.encryptPublicKey === card.previousEncryptPublicKey
  );
}

async function pinFor(card: MigrationPeer) {
  const { deviceId: id, signPublicKey, encryptPublicKey } = card;
  return {
    id,
    signPublicKey,
    encryptPublicKey,
    keyFingerprint: await computeDeviceFingerprint(id, signPublicKey, encryptPublicKey),
  };
}

async function migrationContext(store: LocalStore, userId: string, coordinator: DevicePin) {
  const baseVersion = v.parse(
    v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    (await store.meta.get("keyVersion"))?.value,
  );
  return {
    userId,
    baseVersion,
    coordinatorId: coordinator.id,
    coordinatorFingerprint: coordinator.keyFingerprint,
  };
}

async function collectPeerResponse(
  store: LocalStore,
  self: DevicePin,
  card: MigrationPeer,
  userId: string,
) {
  const pending = v.parse(
    v.optional(peerCommitSchema),
    (await store.meta.get(peerCommitKey))?.value,
  );
  if (
    !pending ||
    pending.next !== self.keyFingerprint ||
    pending.userId !== userId ||
    card.deviceId === pending.coordinator.deviceId ||
    card.deviceId === self.id
  ) {
    throw new Error(invalid);
  }
  const context = await migrationContext(store, userId, await pinFor(pending.coordinator));
  if (context.baseVersion !== pending.baseVersion || !(await verifyMigrationPeer(context, card))) {
    throw new Error(invalid);
  }
  await store.transaction("rw", store.meta, async () => {
    const current = v.parse(peerCommitSchema, (await store.meta.get(peerCommitKey))?.value);
    const trust = await loadDeviceTrust(store, userId);
    if (
      current.coordinator.signature !== pending.coordinator.signature ||
      current.next !== pending.next ||
      current.userId !== userId ||
      (await store.meta.get("keyVersion"))?.value !== context.baseVersion ||
      (await loadDeviceIdentity(store))?.fingerprint !== pending.previous ||
      trust.revoked.includes(card.deviceId) ||
      !trust.pins.some((pin) => matches(pin, card))
    ) {
      throw new Error(invalid);
    }
    const peers = [...current.peers.filter((row) => row.deviceId !== card.deviceId), card];
    await store.meta.put({ key: peerCommitKey, value: { ...current, peers } });
  });
}

export async function exchangeCode(
  store: LocalStore,
  { previous, next }: { previous: DeviceKeyPair; next: DeviceKeyPair },
  mode: "start" | "reply" | "collect",
  code: string,
) {
  const bundle = requireValue(await store.bundle());
  const userId = bundle.id;
  const self = devicePin(next);
  if (mode === "start") {
    return JSON.stringify(
      await signMigrationPeer(await migrationContext(store, userId, self), previous, next),
    );
  }
  if (code.length > 12000) throw new Error(invalid);
  const card = v.parse(migrationPeerSchema, JSON.parse(code));
  const coordinator = mode === "reply" ? await pinFor(card) : self;
  const context = await migrationContext(store, userId, coordinator);
  if (card.deviceId === previous.deviceId) throw new Error(invalid);
  if (!(await verifyMigrationPeer(context, card))) {
    if (mode !== "collect") throw new Error(invalid);
    await collectPeerResponse(store, self, card, userId);
    return "";
  }
  const response = mode === "reply" ? await signMigrationPeer(context, previous, next) : undefined;
  await store.transaction("rw", store.meta, async () => {
    const trust = await loadDeviceTrust(store, userId);
    if (
      trust.revoked.includes(card.deviceId) ||
      trust.revoked.includes(previous.deviceId) ||
      !trust.pins.some((pin) => matches(pin, card)) ||
      (await loadDeviceIdentity(store))?.fingerprint !== previous.fingerprint ||
      (await store.meta.get("keyVersion"))?.value !== context.baseVersion
    ) {
      throw new Error(invalid);
    }
    if (response) {
      const pending = v.parse(
        v.optional(peerCommitSchema),
        (await store.meta.get(peerCommitKey))?.value,
      );
      if (
        pending &&
        pending.baseVersion === context.baseVersion &&
        (pending.userId !== userId ||
          pending.coordinator.deviceId !== card.deviceId ||
          pending.coordinator.encryptPublicKey !== card.encryptPublicKey ||
          pending.coordinator.signPublicKey !== card.signPublicKey)
      ) {
        throw new Error(invalid);
      }
      await store.meta.put({
        key: peerCommitKey,
        value: {
          userId,
          baseVersion: context.baseVersion,
          accessVersion: bundle.passkeyAccess?.keyVersion ?? 1,
          previous: previous.fingerprint,
          next: next.fingerprint,
          coordinator: card,
          peers:
            pending?.baseVersion === context.baseVersion && pending.next === next.fingerprint
              ? pending.peers
              : [],
        },
      });
    } else {
      const saved = v.parse(responsesSchema, (await store.meta.get(responsesKey))?.value);
      await store.meta.put({
        key: responsesKey,
        value: [...saved.filter((row) => row.deviceId !== card.deviceId), card],
      });
    }
  });
  return response ? JSON.stringify(response) : "";
}

export async function migrationTargets(
  store: LocalStore,
  userId: string,
  self: DevicePin,
  other: DevicePin[],
) {
  if (!other.length) return { targets: [self] };
  const context = await migrationContext(store, userId, self);
  const saved = v.parse(responsesSchema, (await store.meta.get(responsesKey))?.value);
  const targets = [self];
  const migrationPeers = [];
  const missing: string[] = [];
  for (const pin of other) {
    const card = saved.find((row) => matches(pin, row));
    if (!card || !(await verifyMigrationPeer(context, card))) {
      missing.push(pin.id.slice(0, 8));
      continue;
    }
    targets.push(await pinFor(card));
    migrationPeers.push(card);
  }
  if (missing.length) {
    throw new Error(
      `返信コードを確認できた端末は ${migrationPeers.length}/${other.length} 台です。「アカウントと端末」で ${missing.join("、")} の端末を確認してください`,
    );
  }
  return { targets, migrationPeers };
}

export async function preparePinChanges(cards: MigrationPeer[], optional: MigrationPeer[] = []) {
  const changes = await Promise.all(
    cards.map(async (card) => ({ card, pin: await pinFor(card), required: true })),
  );
  if (!optional.length) return changes;
  const devices = await api.v1.devices.list();
  for (const card of optional) {
    const pin = await pinFor(card);
    const matchesId = devices.filter((row) => row.id === pin.id);
    const device = matchesId[0];
    if (
      matchesId.length === 1 &&
      device.status === "approved" &&
      device.signPublicKey === pin.signPublicKey &&
      device.encryptPublicKey === pin.encryptPublicKey &&
      device.keyFingerprint === pin.keyFingerprint
    ) {
      changes.push({ card, pin, required: false });
    }
  }
  return changes;
}

export async function applyPinChanges(
  store: LocalStore,
  userId: string,
  selfId: string,
  changes: Awaited<ReturnType<typeof preparePinChanges>>,
) {
  const trust = await loadDeviceTrust(store, userId);
  if (trust.revoked.includes(selfId)) throw new Error(invalid);
  for (const { card, pin, required } of changes) {
    const index = trust.pins.findIndex((old) => matches(old, card));
    if (
      index < 0 ||
      trust.revoked.includes(pin.id) ||
      trust.pendingPins?.some((row) => row.id === pin.id)
    ) {
      if (!required) continue;
      throw new Error(invalid);
    }
    trust.pins[index] = pin;
  }
  await writeDeviceTrust(store, userId, trust);
}

export async function verifyPeerGrant(
  store: LocalStore,
  staged: DeviceKeyPair,
  commit: v.InferOutput<typeof peerCommitSchema>,
) {
  const remote = await api.v1.keys.get();
  const { coordinator, userId } = commit;
  const version = remote.bundle.passkeyAccess?.keyVersion;
  if (
    remote.bundle.id !== userId ||
    remote.version <= commit.baseVersion ||
    !version ||
    version <= commit.accessVersion ||
    staged.fingerprint !== commit.next
  ) {
    throw new Error(invalid);
  }
  const { grant } = await claimDeviceGrant(staged, version);
  if (grant.approverKind !== "device" || grant.approverDeviceId !== coordinator.deviceId) {
    throw new Error(invalid);
  }
  const vak = await unwrapVaultAccessKeyForDevice({
    grant,
    userId,
    approverPublicKey: coordinator.signPublicKey,
    targetDevice: staged,
    expectedAccessKeyVersion: version,
  });
  try {
    const result = await openPersonalHistory(
      store,
      { local: await store.bundle(), next: remote.bundle, pending: true },
      async (load) => ({ opened: await unlockWithAccessKey(remote.bundle, vak, load) }),
    );
    result.opened.clear();
  } finally {
    vak.fill(0);
  }
  return requireValue(remote.bundle.vaults.find((row) => row.kind === "notes"));
}
