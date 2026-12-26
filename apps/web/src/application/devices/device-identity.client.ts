import * as v from "valibot";
import { type DevicePin, loadDeviceTrust } from "@/application/devices/device-trust.client";
import { type SealedVak } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import {
  type DeviceKeyPair,
  deriveRecoveryPublicKey,
  generateDeviceKeyPair,
  open,
  seal,
  signDeviceProof,
  signRecoveryChallenge,
  unwrapVaultAccessKeyForDevice,
  wrapVaultAccessKeyForDevice,
} from "@veylo/crypto";
import {
  type DeviceGrantClaimResponse,
  type DeviceKeyGrant,
  type DeviceProof,
  type DeviceProofPurpose,
  deviceTrustSchema,
  recoveryRegistrationTranscript,
} from "@veylo/shared";
import { type LocalStore, accountStoreExists, createAccountStore } from "@veylo/storage";

const DEVICE_IDENTITY_KEY = "deviceIdentity";
const RUNTIME_VAK_AAD = "veylo:runtime-vak:1";

export function isStoredIdentity(value: unknown): value is DeviceKeyPair {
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

export async function loadDeviceIdentity(store: LocalStore): Promise<DeviceKeyPair | undefined> {
  const row = await store.meta.get(DEVICE_IDENTITY_KEY);
  return isStoredIdentity(row?.value) ? row.value : undefined;
}

export async function peekAccountDeviceIdentity(
  userId: string,
): Promise<DeviceKeyPair | undefined> {
  if (!(await accountStoreExists(userId))) return;
  const store = createAccountStore(userId);
  try {
    const [identity, trustRow] = await Promise.all([
      loadDeviceIdentity(store),
      store.meta.get(`deviceTrust:${userId}`),
    ]);
    if (!identity) return;
    const trust = v.parse(v.optional(deviceTrustSchema), trustRow?.value);
    if (trust?.revoked.includes(identity.deviceId)) return;
    return identity;
  } finally {
    store.close();
  }
}

export async function prepareDeviceIdentity(
  store: LocalStore | null | undefined,
  deviceId: string,
): Promise<DeviceKeyPair> {
  if (store) {
    const existing = await loadDeviceIdentity(store);
    if (existing && existing.deviceId === deviceId) return existing;
  }
  return generateDeviceKeyPair(deviceId);
}

export async function commitDeviceIdentity(store: LocalStore, pair: DeviceKeyPair): Promise<void> {
  await store.transaction("rw", store.meta, async () => {
    const existing = await loadDeviceIdentity(store);
    if (existing?.deviceId === pair.deviceId) {
      if (existing.fingerprint === pair.fingerprint) return;
      if (
        existing.signPrivateKey.algorithm.name === "HKDF" &&
        pair.signPrivateKey.algorithm.name === "ECDSA"
      ) {
        throw new Error("移行済みの端末鍵を旧形式に戻せません");
      }
    }
    await store.meta.put({ key: DEVICE_IDENTITY_KEY, value: pair });
  });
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

async function resolveClaimApproverPublicKey(
  store: LocalStore,
  claimed: DeviceGrantClaimResponse,
  pair: DeviceKeyPair,
  userId: string,
) {
  const { pins, revoked } = await loadDeviceTrust(store, userId);
  const { approverDeviceId, approverKind } = claimed.grant;
  if (revoked.includes(pair.deviceId) || revoked.includes(approverDeviceId)) {
    throw new Error("失効済みの端末から鍵共有を受け取れません");
  }
  if (approverKind === "recovery") throw new Error("復旧キーで保管庫を解除してください");
  const signPublicKey =
    approverDeviceId === pair.deviceId
      ? pair.signPublicKey
      : pins.find(({ id }) => id === approverDeviceId)?.signPublicKey;
  if (!signPublicKey || claimed.approverSignPublicKey !== signPublicKey) {
    throw new Error("鍵共有元の端末を直接照合するか、復旧キーで解除してください");
  }
  return signPublicKey;
}

export async function claimDeviceGrant(pair: DeviceKeyPair, expectedAccessKeyVersion?: number) {
  const opts = await api.v1.devices.grant.options();
  if (opts.deviceId !== pair.deviceId) throw new Error("この端末向けの鍵共有データではありません");
  const deviceProof = await buildDeviceProof(pair, "device-grant", opts.challenge);
  const claimed = await api.v1.devices.grant.claim({ deviceProof });
  if (
    claimed.targetSignPublicKey !== pair.signPublicKey ||
    claimed.targetEncryptPublicKey !== pair.encryptPublicKey
  ) {
    throw new Error("端末の鍵共有先が一致しません");
  }
  if (
    expectedAccessKeyVersion !== undefined &&
    claimed.grant.accessKeyVersion !== expectedAccessKeyVersion
  ) {
    throw new Error("端末の鍵共有世代が一致しません");
  }
  return claimed;
}

export async function claimDeviceAccessKey(
  store: LocalStore,
  pair: DeviceKeyPair,
  userId: string,
  expectedAccessKeyVersion?: number,
) {
  const claimed = await claimDeviceGrant(pair, expectedAccessKeyVersion);
  return unwrapVaultAccessKeyForDevice({
    grant: claimed.grant,
    userId,
    approverPublicKey: await resolveClaimApproverPublicKey(store, claimed, pair, userId),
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

export async function createGrantsForDevices(params: {
  vakBytes: Uint8Array;
  userId: string;
  approver: DeviceKeyPair;
  targets: DevicePin[];
  accessKeyVersion: number;
}): Promise<DeviceKeyGrant[]> {
  const grants: DeviceKeyGrant[] = [];
  for (const target of params.targets) {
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

export async function registerVerifiedRecoveryPublicKey(
  pair: DeviceKeyPair,
  userId: string,
  recoveryKey: string,
): Promise<void> {
  const opts = await api.v1.account.recoveryKey.options();
  if (opts.deviceId !== pair.deviceId) throw new Error("端末が変更されました");
  const recoveryPublicKey = await deriveRecoveryPublicKey(recoveryKey, userId);
  const deviceProof = await buildDeviceProof(pair, "register-recovery", opts.challenge);
  const recoverySignature = await signRecoveryChallenge(
    recoveryKey,
    userId,
    recoveryRegistrationTranscript({
      challenge: opts.challenge,
      userId,
      deviceId: pair.deviceId,
      recoveryPublicKey,
    }),
  );
  await api.v1.account.recoveryKey.verify({
    recoveryPublicKey,
    deviceProof,
    recoverySignature,
  });
}
