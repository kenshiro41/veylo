import * as v from "valibot";
import {
  type DeviceKeyGrant,
  type DeviceProofPurpose,
  type Envelope,
  deviceBindingTranscript,
  deviceGrantAAD,
  deviceGrantSignTranscript,
  deviceKeyGrantSchema,
  deviceProofTranscript,
  devicePublicKeySchema,
  fingerprintSchema,
  recoveryPublicKeySchema,
  signatureSchema,
} from "@veylo/shared";
import { decode, encode, encoder, open, seal } from "./primitives";

export interface DeviceKeyPair {
  deviceId: string;
  signPrivateKey: CryptoKey;
  signPublicKey: string;
  encryptPrivateKey: CryptoKey;
  encryptPublicKey: string;
  fingerprint: string;
}

const ECDSA_ALGO = { name: "ECDSA", namedCurve: "P-256" } as const;
const ECDSA_SIGN = { name: "ECDSA", hash: "SHA-256" } as const;
const ECDH_ALGO = { name: "ECDH", namedCurve: "P-256" } as const;
const PKCS8_ED25519_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

export async function computeDeviceFingerprint(
  deviceId: string,
  signPublicKey: string,
  encryptPublicKey: string,
): Promise<string> {
  const transcript = deviceBindingTranscript(
    deviceId,
    v.parse(devicePublicKeySchema, signPublicKey),
    v.parse(devicePublicKeySchema, encryptPublicKey),
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(transcript)));
  return v.parse(fingerprintSchema, encode(digest));
}

export async function generateDeviceKeyPair(deviceId: string): Promise<DeviceKeyPair> {
  const [signing, encrypting] = await Promise.all([
    crypto.subtle.generateKey(ECDSA_ALGO, false, ["sign", "verify"]),
    crypto.subtle.generateKey(ECDH_ALGO, false, ["deriveBits"]),
  ]);
  const [signSpki, encryptSpki] = await Promise.all([
    crypto.subtle.exportKey("spki", signing.publicKey),
    crypto.subtle.exportKey("spki", encrypting.publicKey),
  ]);
  const signPublicKey = v.parse(devicePublicKeySchema, encode(new Uint8Array(signSpki)));
  const encryptPublicKey = v.parse(devicePublicKeySchema, encode(new Uint8Array(encryptSpki)));
  const fingerprint = await computeDeviceFingerprint(deviceId, signPublicKey, encryptPublicKey);
  return {
    deviceId,
    signPrivateKey: signing.privateKey,
    signPublicKey,
    encryptPrivateKey: encrypting.privateKey,
    encryptPublicKey,
    fingerprint,
  };
}

export async function signDeviceProof(
  signPrivateKey: CryptoKey,
  params: {
    purpose: DeviceProofPurpose;
    challenge: string;
    deviceId: string;
    signPublicKey: string;
    encryptPublicKey: string;
  },
): Promise<string> {
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      ECDSA_SIGN,
      signPrivateKey,
      encoder.encode(deviceProofTranscript(params)),
    ),
  );
  return v.parse(signatureSchema, encode(sig));
}

export async function verifyDeviceProof(
  signPublicKey: string,
  signature: string,
  params: {
    purpose: DeviceProofPurpose;
    challenge: string;
    deviceId: string;
    signPublicKey: string;
    encryptPublicKey: string;
  },
): Promise<boolean> {
  if (signPublicKey !== params.signPublicKey) return false;
  return verifyEcdsaSignature(signPublicKey, signature, deviceProofTranscript(params));
}

export async function verifyEcdsaSignature(
  publicKeyB64: string,
  signatureB64: string,
  transcript: string,
): Promise<boolean> {
  try {
    const parsedPub = v.parse(devicePublicKeySchema, publicKeyB64);
    const sigBytes = decode(v.parse(signatureSchema, signatureB64));
    if (sigBytes.length !== 64) return false;
    const key = await crypto.subtle.importKey("spki", decode(parsedPub), ECDSA_ALGO, false, [
      "verify",
    ]);
    return await crypto.subtle.verify(ECDSA_SIGN, key, sigBytes, encoder.encode(transcript));
  } catch {
    return false;
  }
}

export async function signEcdsaTranscript(
  signPrivateKey: CryptoKey,
  transcript: string,
): Promise<string> {
  const sig = new Uint8Array(
    await crypto.subtle.sign(ECDSA_SIGN, signPrivateKey, encoder.encode(transcript)),
  );
  return v.parse(signatureSchema, encode(sig));
}

export async function generateEphemeralEcdhPair() {
  const ephemeral = await crypto.subtle.generateKey(ECDH_ALGO, false, ["deriveBits"]);
  const spki = await crypto.subtle.exportKey("spki", ephemeral.publicKey);
  return {
    privateKey: ephemeral.privateKey,
    publicKey: v.parse(devicePublicKeySchema, encode(new Uint8Array(spki))),
  };
}

export async function deriveGrantAesKey(
  privateKey: CryptoKey,
  peerSpkiB64: string,
  aad: string,
  salt = "veylo:device-grant:1",
): Promise<CryptoKey> {
  const peerPublicKey = await crypto.subtle.importKey(
    "spki",
    decode(v.parse(devicePublicKeySchema, peerSpkiB64)),
    ECDH_ALGO,
    false,
    [],
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: peerPublicKey }, privateKey, 256),
  );
  try {
    const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: encoder.encode(salt),
        info: encoder.encode(aad),
      },
      hkdf,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  } finally {
    shared.fill(0);
  }
}

export async function wrapVaultAccessKeyForDevice(params: {
  vakBytes: Uint8Array;
  userId: string;
  approverDeviceId: string;
  approverSignKey: CryptoKey;
  approverSignPublicKey: string;
  approverKind?: "device" | "recovery";
  targetDeviceId: string;
  targetSignPublicKey: string;
  targetEncryptPublicKey: string;
  accessKeyVersion: number;
  grantId?: string;
  createdAt?: number;
}): Promise<DeviceKeyGrant> {
  if (params.vakBytes.length !== 32) throw new Error("保管庫の解除鍵の長さが不正です");
  const grantId = params.grantId ?? crypto.randomUUID();
  const createdAt = params.createdAt ?? Date.now();
  const approverKind = params.approverKind ?? "device";
  const approverSignPublicKey =
    approverKind === "recovery"
      ? v.parse(recoveryPublicKeySchema, params.approverSignPublicKey)
      : v.parse(devicePublicKeySchema, params.approverSignPublicKey);
  const ephemeral = await crypto.subtle.generateKey(ECDH_ALGO, false, ["deriveBits"]);
  const ephemeralPublicKey = v.parse(
    devicePublicKeySchema,
    encode(new Uint8Array(await crypto.subtle.exportKey("spki", ephemeral.publicKey))),
  );
  const aad = deviceGrantAAD({
    grantId,
    userId: params.userId,
    approverDeviceId: params.approverDeviceId,
    approverKind,
    approverSignPublicKey,
    targetDeviceId: params.targetDeviceId,
    ephemeralPublicKey,
    targetSignPublicKey: params.targetSignPublicKey,
    targetEncryptPublicKey: params.targetEncryptPublicKey,
    accessKeyVersion: params.accessKeyVersion,
  });
  const aesKey = await deriveGrantAesKey(ephemeral.privateKey, params.targetEncryptPublicKey, aad);
  const wrappedKey: Envelope = await seal(aesKey, params.vakBytes, aad);
  const transcript = deviceGrantSignTranscript({
    grantId,
    userId: params.userId,
    approverDeviceId: params.approverDeviceId,
    approverKind,
    approverSignPublicKey,
    targetDeviceId: params.targetDeviceId,
    targetSignPublicKey: params.targetSignPublicKey,
    targetEncryptPublicKey: params.targetEncryptPublicKey,
    ephemeralPublicKey,
    wrappedKey,
    accessKeyVersion: params.accessKeyVersion,
    createdAt,
  });
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      approverKind === "recovery" ? { name: "Ed25519" } : ECDSA_SIGN,
      params.approverSignKey,
      encoder.encode(transcript),
    ),
  );
  return v.parse(deviceKeyGrantSchema, {
    id: grantId,
    targetDeviceId: params.targetDeviceId,
    approverDeviceId: params.approverDeviceId,
    approverKind,
    accessKeyVersion: params.accessKeyVersion,
    ephemeralPublicKey,
    wrappedKey,
    signature: encode(sig),
    createdAt,
  });
}

export async function verifyDeviceGrantSignature(params: {
  grant: DeviceKeyGrant;
  userId: string;
  approverPublicKey: string;
  targetSignPublicKey: string;
  targetEncryptPublicKey: string;
}): Promise<boolean> {
  const { grant, userId, approverPublicKey, targetSignPublicKey, targetEncryptPublicKey } = params;
  const transcript = deviceGrantSignTranscript({
    grantId: grant.id,
    userId,
    approverDeviceId: grant.approverDeviceId,
    approverKind: grant.approverKind,
    approverSignPublicKey: approverPublicKey,
    targetDeviceId: grant.targetDeviceId,
    targetSignPublicKey,
    targetEncryptPublicKey,
    ephemeralPublicKey: grant.ephemeralPublicKey,
    wrappedKey: grant.wrappedKey,
    accessKeyVersion: grant.accessKeyVersion,
    createdAt: grant.createdAt,
  });
  if (grant.approverKind === "recovery") {
    return verifyRecoverySignature(approverPublicKey, grant.signature, transcript);
  }
  return verifyEcdsaSignature(approverPublicKey, grant.signature, transcript);
}

export async function unwrapVaultAccessKeyForDevice(params: {
  grant: DeviceKeyGrant;
  userId: string;
  approverPublicKey: string;
  targetDevice: DeviceKeyPair;
  expectedAccessKeyVersion?: number;
}): Promise<Uint8Array> {
  const { grant, userId, approverPublicKey, targetDevice } = params;
  if (grant.targetDeviceId !== targetDevice.deviceId) {
    throw new Error("この端末向けの鍵共有データではありません");
  }
  if (
    params.expectedAccessKeyVersion !== undefined &&
    grant.accessKeyVersion !== params.expectedAccessKeyVersion
  ) {
    throw new Error("端末の鍵共有世代が一致しません");
  }
  const verified = await verifyDeviceGrantSignature({
    grant,
    userId,
    approverPublicKey,
    targetSignPublicKey: targetDevice.signPublicKey,
    targetEncryptPublicKey: targetDevice.encryptPublicKey,
  });
  if (!verified) throw new Error("端末の鍵共有署名を検証できませんでした");
  const aad = deviceGrantAAD({
    grantId: grant.id,
    userId,
    approverDeviceId: grant.approverDeviceId,
    approverKind: grant.approverKind,
    approverSignPublicKey: approverPublicKey,
    targetDeviceId: grant.targetDeviceId,
    ephemeralPublicKey: grant.ephemeralPublicKey,
    targetSignPublicKey: targetDevice.signPublicKey,
    targetEncryptPublicKey: targetDevice.encryptPublicKey,
    accessKeyVersion: grant.accessKeyVersion,
  });
  const aesKey = await deriveGrantAesKey(
    targetDevice.encryptPrivateKey,
    grant.ephemeralPublicKey,
    aad,
  );
  const raw = await open(aesKey, grant.wrappedKey, aad);
  if (raw.length === 32) return raw;
  raw.fill(0);
  throw new Error("保管庫の解除鍵の長さが不正です");
}

async function deriveRecoverySeed(recoveryKey: string, userId: string): Promise<Uint8Array> {
  const normalized = recoveryKey.trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(normalized)) throw new Error("復旧キーの形式を確認してください");
  const raw = decode(normalized);
  try {
    const hkdf = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: encoder.encode("veylo:recovery-auth:1"),
        info: encoder.encode(userId),
      },
      hkdf,
      256,
    );
    return new Uint8Array(bits);
  } finally {
    raw.fill(0);
  }
}

export async function deriveRecoveryAuthKeyPair(
  recoveryKey: string,
  userId: string,
): Promise<{ privateKey: CryptoKey; publicKey: string }> {
  const seed = await deriveRecoverySeed(recoveryKey, userId);
  const pkcs8 = new Uint8Array(PKCS8_ED25519_PREFIX.length + seed.length);
  pkcs8.set(PKCS8_ED25519_PREFIX);
  pkcs8.set(seed, PKCS8_ED25519_PREFIX.length);
  try {
    const temp = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, ["sign"]);
    const jwk = await crypto.subtle.exportKey("jwk", temp);
    const publicKey = v.parse(recoveryPublicKeySchema, jwk.x);
    const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, [
      "sign",
    ]);
    return { privateKey, publicKey };
  } finally {
    seed.fill(0);
    pkcs8.fill(0);
  }
}

export async function deriveRecoveryPublicKey(
  recoveryKey: string,
  userId: string,
): Promise<string> {
  const { publicKey } = await deriveRecoveryAuthKeyPair(recoveryKey, userId);
  return publicKey;
}

export async function signRecoveryChallenge(
  recoveryKey: string,
  userId: string,
  transcript: string,
): Promise<string> {
  const { privateKey } = await deriveRecoveryAuthKeyPair(recoveryKey, userId);
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "Ed25519" }, privateKey, encoder.encode(transcript)),
  );
  return v.parse(signatureSchema, encode(sig));
}

export async function verifyRecoverySignature(
  recoveryPublicKey: string,
  signature: string,
  transcript: string,
): Promise<boolean> {
  try {
    const parsedPub = v.parse(recoveryPublicKeySchema, recoveryPublicKey);
    const sigBytes = decode(v.parse(signatureSchema, signature));
    if (sigBytes.length !== 64) return false;
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "OKP", crv: "Ed25519", x: parsedPub, ext: true },
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      sigBytes,
      encoder.encode(transcript),
    );
  } catch {
    return false;
  }
}
