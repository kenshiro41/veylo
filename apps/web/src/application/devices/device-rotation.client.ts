import {
  buildDeviceProof,
  createGrantsForDevices,
  loadDeviceIdentity,
} from "@/application/devices/device-identity.client";
import { stagePqIdentity, recordPqDispatch } from "@/application/devices/device-migration.client";
import {
  type DevicePin,
  devicePin,
  loadDeviceTrust,
  rememberRevokedDevices,
} from "@/application/devices/device-trust.client";
import { type VaultState, useVault } from "@/application/vault-state.client";
import { prepareOwnerRewraps } from "@/application/workspaces/workspace-recovery.client";
import {
  loadConfirmedWorkspaceCheckpoint,
  loadStagedWorkspaceRotation,
} from "@/application/workspaces/workspace-trust.client";
import { api } from "@veylo/api-client";
import {
  type Unlocked,
  decryptAccountDisplayName,
  encryptAccountDisplayName,
  type DeviceKeyPair,
  type rotateVaultWithNewAccessKey,
  type RotationRecovery,
  deriveRecoveryPublicKey,
  signLegacyMigration,
  signWorkspaceMigration,
  workspaceCheckpointDigest,
  signRecoveryChallenge,
} from "@veylo/crypto";
import {
  type MigrationPeer,
  type MigrationWorkspace,
  type KeyBundle,
  type Envelope,
  requireValue,
  PQ_REVIEW,
  recoveryChangeTranscript,
} from "@veylo/shared";
import { MAX_KEY_UPDATE_GRANTS } from "@veylo/shared/requests";
import { type LocalStore } from "@veylo/storage";
import { exchangeCode, migrationTargets } from "./migration-peers.client";

export type RotationRecipients = {
  userId: string;
  deviceId: string;
  migration?: boolean;
  migrationWorkspaces?: MigrationWorkspace[];
  recipients: Pick<DevicePin, "id" | "keyFingerprint">[];
};

export function completeRevocationRotation(
  followUp: VaultState["revocationRotation"],
  confirmation: RotationRecipients | undefined,
  notesKeyVersion: number,
) {
  if (
    confirmation &&
    followUp?.userId === confirmation.userId &&
    followUp.deviceId === confirmation.deviceId &&
    followUp.notesKeyVersion === undefined &&
    useVault.getState().revocationRotation === followUp
  ) {
    useVault.setState({ revocationRotation: { ...followUp, notesKeyVersion } });
  }
}

export async function exchangeMigration(
  store: LocalStore,
  mode: Parameters<typeof exchangeCode>[2],
  code: string,
) {
  const session = useVault.getState().session;
  const identity = await loadDeviceIdentity(store);
  if (
    !session?.approved ||
    session.deviceId !== identity?.deviceId ||
    session.userId !== (await store.bundle())?.id
  ) {
    throw new Error(recipientsChanged);
  }
  const next = await stagePqIdentity(store, identity);
  return exchangeCode(store, { previous: identity, next }, mode, code);
}
const recipientsChanged =
  "配布先が一致しません。端末の状態と確認コードを照合し、配布先を確認し直してください";

export async function listDevicesAndRememberRevocations(
  store: LocalStore,
  userId: string | undefined,
  signal?: AbortSignal,
) {
  const devices = await api.v1.devices.list(signal);
  if (userId && useVault.getState().session?.userId === userId) {
    const revoked = devices.filter((device) => device.status === "revoked");
    if (revoked.length) {
      await rememberRevokedDevices(
        store,
        userId,
        revoked.map((device) => device.id),
      );
    }
  }
  return devices;
}

function assertNoUncertainRecipients(trust: Awaited<ReturnType<typeof loadDeviceTrust>>) {
  if (trust.pendingPins?.some(({ id }) => !trust.revoked.includes(id))) {
    throw new Error("未確定の端末承認を再試行するか、拒否・失効してから鍵を更新してください");
  }
}

async function localRotationTargets(store: LocalStore, userId: string, deviceId: string) {
  const identity = await loadDeviceIdentity(store);
  const trust = await loadDeviceTrust(store, userId);
  const { revoked } = trust;
  const { session, approvalRequest } = useVault.getState();
  if (
    approvalRequest ||
    !session?.approved ||
    session.userId !== userId ||
    session.deviceId !== deviceId
  ) {
    throw new Error(recipientsChanged);
  }
  if (!identity || identity.deviceId !== deviceId || revoked.includes(deviceId)) {
    throw new Error("この端末の暗号鍵を確認できません");
  }
  assertNoUncertainRecipients(trust);
  return resolveTargets(store, userId, identity, trust);
}

async function resolveTargets(
  store: LocalStore,
  userId: string,
  identity: DeviceKeyPair,
  { pins, revoked }: Awaited<ReturnType<typeof loadDeviceTrust>>,
): Promise<{
  identity: DeviceKeyPair;
  targets: DevicePin[];
  previous?: DeviceKeyPair;
  previousTargets?: DevicePin[];
  migrationPeers?: MigrationPeer[];
  migrationWorkspaces?: MigrationWorkspace[];
}> {
  const { deviceId } = identity;
  const revokedIds = new Set(revoked);
  const targets = [
    devicePin(identity),
    ...pins
      .filter((pin) => pin.id !== deviceId && !revokedIds.has(pin.id))
      .toSorted((a, b) => a.id.localeCompare(b.id)),
  ];
  if (new Set(targets.map(({ id }) => id)).size !== targets.length) {
    throw new Error(recipientsChanged);
  }
  if (PQ_REVIEW && identity.signPrivateKey.algorithm.name === "ECDSA") {
    const next = await stagePqIdentity(store, identity);
    return {
      identity: next,
      ...(await migrationTargets(store, userId, devicePin(next), targets.slice(1))),
      migrationWorkspaces: await ownedMigrationWorkspaces(store, userId),
      previousTargets: targets,
      previous: identity,
    };
  }
  return { identity, targets };
}

async function ownedMigrationWorkspaces(store: LocalStore, userId: string) {
  const owned: MigrationWorkspace[] = [];
  for (const w of useVault.getState().workspaces) {
    if (w.revoked || (!w.access && !w.grantRequired)) continue;
    const previous = await loadConfirmedWorkspaceCheckpoint(store, w.id);
    if (
      (await loadStagedWorkspaceRotation(store, w.id)) ||
      !!previous !== !!w.grantRequired ||
      !w.access ||
      (previous &&
        (previous.workspaceId !== w.id ||
          previous.ownerId !== w.ownerId ||
          previous.keyVersion !== w.keyVersion ||
          previous.historyDigest !== w.history?.head.digest))
    ) {
      throw new Error("移行前の共有鍵と未確定の更新を確認してください");
    }
    if (w.ownerId === userId) {
      owned.push({
        id: w.id,
        keyVersion: w.keyVersion ?? 1,
        checkpointDigest: previous ? await workspaceCheckpointDigest(previous) : undefined,
      });
    }
  }
  return owned.length ? owned.toSorted((a, b) => a.id.localeCompare(b.id)) : undefined;
}

async function stageMigrationProofs(
  store: LocalStore,
  owned: MigrationWorkspace[],
  previous: DeviceKeyPair,
  identity: DeviceKeyPair,
) {
  for (const row of owned) {
    if (!row.checkpointDigest) continue;
    const checkpoint = await loadConfirmedWorkspaceCheckpoint(store, row.id);
    if (!checkpoint || (await workspaceCheckpointDigest(checkpoint)) !== row.checkpointDigest) {
      throw new Error(recipientsChanged);
    }
    const signature = await signWorkspaceMigration(checkpoint, previous, identity);
    await store.meta.put({ key: `workspace-migration:${row.id}`, value: signature });
  }
}

export async function rotationRecipients(store: LocalStore): Promise<RotationRecipients> {
  const { session } = useVault.getState();
  if (!session?.approved) throw new Error("配布先を確認するには承認済み端末でログインしてください");
  const { userId, deviceId } = session;
  const { targets, previous, migrationWorkspaces } = await localRotationTargets(
    store,
    userId,
    deviceId,
  );
  return {
    userId,
    deviceId,
    ...(previous ? { migration: true, migrationWorkspaces } : {}),
    recipients: targets.map(({ id, keyFingerprint }) => ({ id, keyFingerprint })),
  };
}

export async function requireCurrentRotationTargets(
  store: LocalStore,
  userId: string,
  confirmed: RotationRecipients,
) {
  if (confirmed.userId !== userId) throw new Error(recipientsChanged);
  const current = await localRotationTargets(store, userId, confirmed.deviceId);
  if (
    JSON.stringify(confirmed.migrationWorkspaces) !== JSON.stringify(current.migrationWorkspaces) ||
    !!confirmed.migration !== !!current.previous ||
    confirmed.recipients.length !== current.targets.length ||
    current.targets.some(
      ({ id, keyFingerprint }, index) =>
        id !== confirmed.recipients[index]?.id ||
        keyFingerprint !== confirmed.recipients[index]?.keyFingerprint,
    )
  ) {
    throw new Error(recipientsChanged);
  }
  return current;
}

function assertRotationRecipientLimit(devices: Awaited<ReturnType<typeof api.v1.devices.list>>) {
  const enrolled = new Set(
    devices
      .filter(
        ({ status, signPublicKey, encryptPublicKey }) =>
          status === "approved" && signPublicKey && encryptPublicKey,
      )
      .map(({ id }) => id),
  );
  if (enrolled.size > MAX_KEY_UPDATE_GRANTS) {
    throw new Error(
      `鍵を配布できる承認済み端末は${MAX_KEY_UPDATE_GRANTS}台までです。「アカウントと端末」で不要な端末を失効し、配布先を確認し直してください`,
    );
  }
}

export async function verifyRotationRecipients(
  store: LocalStore,
  userId: string,
  confirmed: RotationRecipients,
) {
  if (confirmed.userId !== userId) throw new Error(recipientsChanged);
  const devices = await listDevicesAndRememberRevocations(store, userId);
  assertRotationRecipientLimit(devices);
  const current = await requireCurrentRotationTargets(store, userId, confirmed);
  const targets = current.previousTargets ?? current.targets;
  assertListedTargets(devices, targets);
  return current;
}

function assertListedTargets(
  devices: Awaited<ReturnType<typeof api.v1.devices.list>>,
  targets: DevicePin[],
) {
  const expected = new Map(targets.map((target) => [target.id, target]));
  const seen = new Set<string>();
  for (const device of devices) {
    if (seen.has(device.id)) throw new Error(recipientsChanged);
    seen.add(device.id);
    if (device.status !== "approved") continue;
    const target = expected.get(device.id);
    if (
      !target ||
      device.signPublicKey !== target.signPublicKey ||
      device.encryptPublicKey !== target.encryptPublicKey ||
      device.keyFingerprint !== target.keyFingerprint
    ) {
      throw new Error(recipientsChanged);
    }
    expected.delete(device.id);
  }
  if (expected.size) throw new Error(recipientsChanged);
}

async function signRecoveryChange(
  {
    identity,
    previous,
    migrationPeers,
    migrationWorkspaces,
  }: Awaited<ReturnType<typeof verifyRotationRecipients>>,
  bundle: KeyBundle,
  {
    baseVersion,
    store,
    profile,
  }: { baseVersion: number; store: LocalStore; profile?: { previous: Envelope; keys: Unlocked } },
  keys: { recoveryKey: string; nextRecoveryKey: string } | string,
) {
  if (typeof keys === "string") {
    if (previous) throw new Error("端末鍵の移行には復旧キーの再発行が必要です");
    return;
  }
  const userId = bundle.id;
  const recoveryPublicKey = await deriveRecoveryPublicKey(keys.nextRecoveryKey, userId);
  if (previous && migrationWorkspaces) {
    await stageMigrationProofs(store, migrationWorkspaces, previous, identity);
  }
  const workspaceRecovery =
    previous && !migrationWorkspaces?.some((w) => w.checkpointDigest)
      ? undefined
      : await prepareOwnerRewraps(store, bundle, keys);
  const migrationDisplayName =
    previous && profile
      ? {
          previous: profile.previous,
          next: await encryptAccountDisplayName(
            bundle,
            profile.keys,
            requireValue(await decryptAccountDisplayName(bundle, profile.keys, profile.previous)),
          ),
        }
      : undefined;
  const challenge = recoveryChangeTranscript({
    migrationDisplayName,
    workspaceRecovery,
    migrationWorkspaces,
    userId,
    deviceId: identity.deviceId,
    baseVersion,
    bundle,
    recoveryPublicKey,
    migrationPeers,
    migration: previous ? identity : undefined,
  });
  return {
    migrationDisplayName,
    migrationPeers,
    migrationWorkspaces,
    workspaceRecovery,
    recoveryPublicKey,
    ...(previous
      ? await signLegacyMigration({
          devicePrivateKey: previous.signPrivateKey,
          recoveryKey: keys.recoveryKey,
          userId,
          transcript: challenge,
        })
      : { previousSignature: await signRecoveryChallenge(keys.recoveryKey, userId, challenge) }),
    recoverySignature: await signRecoveryChallenge(keys.nextRecoveryKey, userId, challenge),
    deviceProof: await buildDeviceProof(identity, "change-recovery", challenge),
  };
}

export async function prepareRotationGrants(
  store: LocalStore,
  recipients: Awaited<ReturnType<typeof verifyRotationRecipients>>,
  rotated: Awaited<ReturnType<typeof rotateVaultWithNewAccessKey>>,
  params: {
    baseVersion: number;
    recoveryKey: RotationRecovery;
    profile?: { previous: Envelope; keys: Unlocked };
  },
) {
  const { identity, previous, targets } = recipients;
  const { bundle, vakBytes, accessKeyVersion } = rotated;
  const recoveryChange = await signRecoveryChange(
    recipients,
    bundle,
    { baseVersion: params.baseVersion, store, profile: params.profile },
    params.recoveryKey,
  );
  const grants = await createGrantsForDevices({
    vakBytes,
    userId: bundle.id,
    approver: identity,
    targets,
    accessKeyVersion,
  });
  if (previous) {
    await recordPqDispatch(store, previous, identity, {
      bundle,
      peers: recipients.migrationPeers,
      grant: grants[0],
      vakBytes,
      version: params.baseVersion + 1,
    });
  }
  return { grants, recoveryChange };
}
