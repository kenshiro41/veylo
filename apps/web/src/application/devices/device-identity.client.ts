import { type SealedVak, db } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import {
  type DeviceKeyPair,
  computeDeviceFingerprint,
  generateDeviceKeyPair,
  open,
  seal,
  signDeviceProof,
  unwrapVaultAccessKeyForDevice,
  wrapVaultAccessKeyForDevice,
} from "@veylo/crypto";
import {
  type Device,
  type DeviceGrantClaimResponse,
  type DeviceKeyGrant,
  type DeviceProof,
  type DeviceProofPurpose,
} from "@veylo/shared";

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

function resolveClaimApproverPublicKey(claimed: DeviceGrantClaimResponse, pair: DeviceKeyPair) {
  if (claimed.grant.approverKind === "recovery") {
    if (claimed.grant.approverDeviceId !== pair.deviceId)
      throw new Error("承認元端末の情報が不正です");
    if (!claimed.recoveryPublicKey) throw new Error("承認元端末の公開鍵を確認できませんでした");
    return claimed.recoveryPublicKey;
  }
  if (claimed.grant.approverDeviceId === pair.deviceId) {
    if (claimed.approverSignPublicKey !== pair.signPublicKey)
      throw new Error("承認元端末の公開鍵が一致しません");
    return pair.signPublicKey;
  }
  if (!claimed.approverSignPublicKey) throw new Error("承認元端末の公開鍵を確認できませんでした");
  return claimed.approverSignPublicKey;
}

export async function claimDeviceAccessKey(
  pair: DeviceKeyPair,
  userId: string,
  expectedAccessKeyVersion?: number,
) {
  const opts = await api.v1.devices.grant.options();
  if (opts.deviceId !== pair.deviceId) throw new Error("この端末向けの鍵共有データではありません");
  const deviceProof = await buildDeviceProof(pair, "device-grant", opts.challenge);
  const claimed = await api.v1.devices.grant.claim({ deviceProof });
  if (
    claimed.targetSignPublicKey !== pair.signPublicKey ||
    claimed.targetEncryptPublicKey !== pair.encryptPublicKey
  )
    throw new Error("端末の鍵共有先が一致しません");
  if (
    expectedAccessKeyVersion !== undefined &&
    claimed.grant.accessKeyVersion !== expectedAccessKeyVersion
  )
    throw new Error("端末の鍵共有世代が一致しません");
  const approverPublicKey = resolveClaimApproverPublicKey(claimed, pair);
  return unwrapVaultAccessKeyForDevice({
    grant: claimed.grant,
    userId,
    approverPublicKey,
    targetDevice: pair,
    expectedAccessKeyVersion,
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

async function assertRotationTargetKeys(
  target: {
    id: string;
    signPublicKey: string;
    encryptPublicKey: string;
    keyFingerprint?: string | null;
  },
  approver: DeviceKeyPair,
) {
  if (
    target.id === approver.deviceId &&
    (target.signPublicKey !== approver.signPublicKey ||
      target.encryptPublicKey !== approver.encryptPublicKey ||
      (target.keyFingerprint && target.keyFingerprint !== approver.fingerprint))
  )
    throw new Error("この端末の公開鍵情報が一致しません");
  if (!target.keyFingerprint) return;
  const computed = await computeDeviceFingerprint(
    target.id,
    target.signPublicKey,
    target.encryptPublicKey,
  );
  if (computed !== target.keyFingerprint)
    throw new Error("承認済み端末の公開鍵とフィンガープリントが一致しません");
}

export async function createGrantsForDevices(params: {
  vakBytes: Uint8Array;
  userId: string;
  approver: DeviceKeyPair;
  targets: Pick<
    Device,
    "id" | "status" | "signPublicKey" | "encryptPublicKey" | "keyFingerprint"
  >[];
  accessKeyVersion: number;
}): Promise<DeviceKeyGrant[]> {
  const grants: DeviceKeyGrant[] = [];
  for (const target of params.targets) {
    if (target.status !== "approved" || !target.signPublicKey || !target.encryptPublicKey) continue;
    await assertRotationTargetKeys(
      {
        id: target.id,
        signPublicKey: target.signPublicKey,
        encryptPublicKey: target.encryptPublicKey,
        keyFingerprint: target.keyFingerprint,
      },
      params.approver,
    );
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
