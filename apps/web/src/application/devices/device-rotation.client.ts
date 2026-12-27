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
import { api } from "@veylo/api-client";
import {
  type DeviceKeyPair,
  type rotateVaultWithNewAccessKey,
  type RotationRecovery,
  deriveRecoveryPublicKey,
  signLegacyMigration,
  signRecoveryChallenge,
} from "@veylo/crypto";
import { type KeyBundle, PQ_REVIEW, recoveryChangeTranscript } from "@veylo/shared";
import { MAX_KEY_UPDATE_GRANTS } from "@veylo/shared/requests";
import { type LocalStore } from "@veylo/storage";

export type RotationRecipients = {
  userId: string;
  deviceId: string;
  migration?: boolean;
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
  const { pins, revoked } = trust;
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
  return resolveTargets(store, identity, pins, revoked);
}

async function resolveTargets(
  store: LocalStore,
  identity: DeviceKeyPair,
  pins: DevicePin[],
  revoked: string[],
) {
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
    if (targets.length !== 1) {
      throw new Error(
        "複数端末の一括移行には対応していません。未同期の編集と旧端末を保持してください",
      );
    }
    const next = await stagePqIdentity(store, identity);
    return { identity: next, targets: [devicePin(next)], previous: identity };
  }
  return { identity, targets };
}

export async function rotationRecipients(store: LocalStore): Promise<RotationRecipients> {
  const { session } = useVault.getState();
  if (!session?.approved) throw new Error("配布先を確認するには承認済み端末でログインしてください");
  const { userId, deviceId } = session;
  const { targets, previous } = await localRotationTargets(store, userId, deviceId);
  return {
    userId,
    deviceId,
    ...(previous ? { migration: true } : {}),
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
  const targets = current.previous ? [devicePin(current.previous)] : current.targets;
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
  { identity, previous }: Awaited<ReturnType<typeof verifyRotationRecipients>>,
  bundle: KeyBundle,
  { baseVersion, store }: { baseVersion: number; store: LocalStore },
  keys: { recoveryKey: string; nextRecoveryKey: string } | string,
) {
  if (typeof keys === "string") {
    if (previous) throw new Error("端末鍵の移行には復旧キーの再発行が必要です");
    return;
  }
  const userId = bundle.id;
  const recoveryPublicKey = await deriveRecoveryPublicKey(keys.nextRecoveryKey, userId);
  const workspaceRecovery = previous ? undefined : await prepareOwnerRewraps(store, bundle, keys);
  const challenge = recoveryChangeTranscript({
    workspaceRecovery,
    userId,
    deviceId: identity.deviceId,
    baseVersion,
    bundle,
    recoveryPublicKey,
    migration: previous ? identity : undefined,
  });
  return {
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
  params: { baseVersion: number; recoveryKey: RotationRecovery },
) {
  const { identity, previous, targets } = recipients;
  const { bundle, vakBytes, accessKeyVersion } = rotated;
  const recoveryChange = await signRecoveryChange(
    recipients,
    bundle,
    { baseVersion: params.baseVersion, store },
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
      grant: grants[0],
      vakBytes,
      version: params.baseVersion + 1,
    });
  }
  return { grants, recoveryChange };
}
