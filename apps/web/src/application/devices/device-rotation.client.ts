import { loadDeviceIdentity } from "@/application/devices/device-identity.client";
import {
  type DevicePin,
  devicePin,
  loadDeviceTrust,
  rememberRevokedDevices,
} from "@/application/devices/device-trust.client";
import { type VaultState, useVault } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";

export type RotationRecipients = {
  userId: string;
  deviceId: string;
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
  )
    useVault.setState({ revocationRotation: { ...followUp, notesKeyVersion } });
}

const recipientsChanged =
  "配布先が一致しません。端末の状態と確認コードを照合し、配布先を確認し直してください";

export async function listDevicesAndRememberRevocations(
  userId: string | undefined,
  signal?: AbortSignal,
) {
  const devices = await api.v1.devices.list(signal);
  if (userId && useVault.getState().session?.userId === userId) {
    const revoked = devices.filter((device) => device.status === "revoked");
    if (revoked.length)
      await rememberRevokedDevices(
        userId,
        revoked.map((device) => device.id),
      );
  }
  return devices;
}

async function localRotationTargets(userId: string, deviceId: string) {
  const identity = await loadDeviceIdentity();
  const { pins, revoked } = await loadDeviceTrust(userId);
  const { session, approvalRequest } = useVault.getState();
  if (
    approvalRequest ||
    !session?.approved ||
    session.userId !== userId ||
    session.deviceId !== deviceId
  )
    throw new Error(recipientsChanged);
  if (!identity || identity.deviceId !== deviceId || revoked.includes(deviceId))
    throw new Error("この端末の暗号鍵を確認できません");
  const revokedIds = new Set(revoked);
  const targets = [
    devicePin(identity),
    ...pins
      .filter((pin) => pin.id !== deviceId && !revokedIds.has(pin.id))
      .toSorted((a, b) => a.id.localeCompare(b.id)),
  ];
  if (new Set(targets.map(({ id }) => id)).size !== targets.length)
    throw new Error(recipientsChanged);
  return { identity, targets };
}

export async function rotationRecipients(): Promise<RotationRecipients> {
  const { session } = useVault.getState();
  if (!session?.approved) throw new Error("配布先を確認するには承認済み端末でログインしてください");
  const { userId, deviceId } = session;
  const { targets } = await localRotationTargets(userId, deviceId);
  return {
    userId,
    deviceId,
    recipients: targets.map(({ id, keyFingerprint }) => ({ id, keyFingerprint })),
  };
}

export async function requireCurrentRotationTargets(userId: string, confirmed: RotationRecipients) {
  if (confirmed.userId !== userId) throw new Error(recipientsChanged);
  const current = await localRotationTargets(userId, confirmed.deviceId);
  if (
    confirmed.recipients.length !== current.targets.length ||
    current.targets.some(
      ({ id, keyFingerprint }, index) =>
        id !== confirmed.recipients[index]?.id ||
        keyFingerprint !== confirmed.recipients[index]?.keyFingerprint,
    )
  )
    throw new Error(recipientsChanged);
  return current;
}

export async function verifyRotationRecipients(userId: string, confirmed: RotationRecipients) {
  if (confirmed.userId !== userId) throw new Error(recipientsChanged);
  const devices = await listDevicesAndRememberRevocations(userId);
  const current = await requireCurrentRotationTargets(userId, confirmed);
  const expected = new Map(current.targets.map((target) => [target.id, target]));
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
    )
      throw new Error(recipientsChanged);
    expected.delete(device.id);
  }
  if (expected.size) throw new Error(recipientsChanged);
  return current;
}
