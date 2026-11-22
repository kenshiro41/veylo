import {
  type DeviceKeyPair,
  generateDeviceKeyPair,
  open,
  seal,
  signDeviceProof,
  unwrapVaultAccessKeyForDevice,
  wrapVaultAccessKeyForDevice,
} from "@veylo/crypto";
import {
  type Device,
  type DeviceKeyGrant,
  type DeviceProof,
  type DeviceProofPurpose,
} from "@veylo/shared";
import { api } from "@veylo/api-client";
import { type SealedVak, db } from "./vault-state.client";

const DEVICE_IDENTITY_KEY = "deviceIdentity";
const RUNTIME_VAK_AAD = "veylo:runtime-vak:1";

function isStoredIdentity(value: unknown): value is DeviceKeyPair {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<DeviceKeyPair>;
  return (
    typeof candidate.deviceId === "string" &&
    typeof candidate.signPublicKey === "string" &&
    typeof candidate.encryptPublicKey === "string" &&
    typeof candidate.fingerprint === "string" &&
    candidate.signPrivateKey instanceof CryptoKey &&
    candidate.encryptPrivateKey instanceof CryptoKey
  );
}

export async function loadDeviceIdentity(): Promise<DeviceKeyPair | undefined> {
  const row = await db.meta.get(DEVICE_IDENTITY_KEY);
  return isStoredIdentity(row?.value) ? row.value : undefined;
}

export async function prepareDeviceIdentity(deviceId: string): Promise<DeviceKeyPair> {
  const existing = await loadDeviceIdentity();
  if (existing && existing.deviceId === deviceId) return existing;
  return generateDeviceKeyPair(deviceId);
}

export async function commitDeviceIdentity(pair: DeviceKeyPair): Promise<void> {
  const existing = await loadDeviceIdentity();
  if (existing && existing.deviceId === pair.deviceId && existing.fingerprint === pair.fingerprint)
    return;
  await db.meta.put({ key: DEVICE_IDENTITY_KEY, value: pair });
}

export async function buildDeviceProof(
  pair: DeviceKeyPair,
  purpose: DeviceProofPurpose,
  challenge: string,
): Promise<DeviceProof> {
  const signature = await signDeviceProof(pair.signPrivateKey, {
    purpose,
    challenge,
    deviceId: pair.deviceId,
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
  });
  return {
    deviceId: pair.deviceId,
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    signature,
  };
}

export async function sealRuntimeVak(vakBytes: Uint8Array, keyVersion: number): Promise<SealedVak> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const envelope = await seal(key, vakBytes, RUNTIME_VAK_AAD);
  return { key, envelope, keyVersion };
}

export async function openRuntimeVak(sealed: SealedVak): Promise<Uint8Array> {
  return open(sealed.key, sealed.envelope, RUNTIME_VAK_AAD);
}

export async function claimDeviceAccessKey(pair: DeviceKeyPair, userId: string) {
  const opts = await api.v1.devices.grant.options();
  const deviceProof = await buildDeviceProof(pair, "device-grant", opts.challenge);
  const claimed = await api.v1.devices.grant.claim({ deviceProof });
  const approverPublicKey =
    claimed.grant.approverKind === "recovery"
      ? claimed.recoveryPublicKey
      : claimed.approverSignPublicKey;
  if (!approverPublicKey) throw new Error("承認元端末の公開鍵を確認できませんでした");
  return unwrapVaultAccessKeyForDevice({
    grant: claimed.grant,
    userId,
    approverPublicKey,
    targetDevice: pair,
  });
}

export async function createSelfDeviceGrant(
  pair: DeviceKeyPair,
  userId: string,
  vakBytes: Uint8Array,
  accessKeyVersion: number,
): Promise<DeviceKeyGrant> {
  return wrapVaultAccessKeyForDevice({
    vakBytes,
    userId,
    approverDeviceId: pair.deviceId,
    approverSignKey: pair.signPrivateKey,
    approverSignPublicKey: pair.signPublicKey,
    targetDeviceId: pair.deviceId,
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
    accessKeyVersion,
  });
}

export async function storeSelfDeviceGrant(
  pair: DeviceKeyPair,
  userId: string,
  vakBytes: Uint8Array,
  accessKeyVersion: number,
) {
  const grant = await createSelfDeviceGrant(pair, userId, vakBytes, accessKeyVersion);
  await api.v1.devices.grant.storeSelf({ grant });
}

export async function createGrantsForDevices(params: {
  vakBytes: Uint8Array;
  userId: string;
  approver: DeviceKeyPair;
  targets: Pick<Device, "id" | "status" | "signPublicKey" | "encryptPublicKey">[];
  accessKeyVersion: number;
}): Promise<DeviceKeyGrant[]> {
  const grants: DeviceKeyGrant[] = [];
  for (const target of params.targets) {
    if (target.status !== "approved" || !target.signPublicKey || !target.encryptPublicKey) continue;
    grants.push(
      await wrapVaultAccessKeyForDevice({
        vakBytes: params.vakBytes,
        userId: params.userId,
        approverDeviceId: params.approver.deviceId,
        approverSignKey: params.approver.signPrivateKey,
        approverSignPublicKey: params.approver.signPublicKey,
        targetDeviceId: target.id,
        targetSignPublicKey: target.signPublicKey,
        targetEncryptPublicKey: target.encryptPublicKey,
        accessKeyVersion: params.accessKeyVersion,
      }),
    );
  }
  return grants;
}
