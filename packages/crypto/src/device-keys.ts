import {
  ECDSA_ALGO,
  ECDSA_SIGN,
  deriveLegacyRecoveryAuthKeyPair,
  deriveRecoverySeed,
  verifyClassical,
} from "./legacy-auth";
export {
  signLegacyMigration,
  verifyLegacyMigrationSignatures,
  deriveLegacyRecoveryAuthKeyPair,
} from "./legacy-auth";
import * as v from "valibot";
import {
  type DeviceKeyGrant,
  type DeviceProofPurpose,
  migrationProofSchema,
  type DeviceProof,
  type Envelope,
  deviceBindingTranscript,
  deviceGrantAAD,
  deviceGrantSignTranscript,
  deviceKeyGrantSchema,
  deviceProofTranscript,
  devicePublicKeySchema,
  deviceEncryptionKeySchema,
  PQ_REVIEW,
  fingerprintSchema,
  recoveryPublicKeySchema,
  legacySignature,
  signatureSchema,
} from "@veylo/shared";
import {
  loadPqSuite,
  prepareGrant,
  openGrantSource,
  deriveGrantAesKey,
  ECDH_ALGO,
} from "./grant-key";
import { decode, encode, encoder, open, seal } from "./primitives";

export interface DeviceKeyPair {
  deviceId: string;
  signPrivateKey: CryptoKey;
  signPublicKey: string;
  encryptPrivateKey: CryptoKey;
  encryptPublicKey: string;
  fingerprint: string;
}

export async function computeDeviceFingerprint(
  deviceId: string,
  signPublicKey: string,
  encryptPublicKey: string,
): Promise<string> {
  const transcript = deviceBindingTranscript(
    deviceId,
    v.parse(devicePublicKeySchema, signPublicKey),
    v.parse(deviceEncryptionKeySchema, encryptPublicKey),
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(transcript)));
  return v.parse(fingerprintSchema, encode(digest));
}

export async function generateDeviceKeyPair(deviceId: string): Promise<DeviceKeyPair> {
  if (PQ_REVIEW) {
    const pq = await loadPqSuite();
    const [signPrivateKey, encryptPrivateKey] = await Promise.all([
      pq.createRoot(),
      pq.createRoot(),
    ]);
    const signPublicKey = await pq.compositePublicKey(signPrivateKey);
    const encryptPublicKey = await pq.kemPublicKey(encryptPrivateKey);
    return {
      deviceId,
      signPrivateKey,
      encryptPrivateKey,
      signPublicKey,
      encryptPublicKey,
      fingerprint: await computeDeviceFingerprint(deviceId, signPublicKey, encryptPublicKey),
    };
  }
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
  return signTranscript(signPrivateKey, deviceProofTranscript(params));
}

export async function signLegacyAuthentication(
  pair: DeviceKeyPair,
  challenge: string,
  purpose: "reauth" | "login",
): Promise<DeviceProof> {
  if (!PQ_REVIEW) throw new Error("鍵の移行は有効ではありません");
  const { deviceId, signPublicKey, encryptPublicKey } = pair;
  const data = deviceProofTranscript({
    deviceId,
    signPublicKey,
    encryptPublicKey,
    challenge,
    purpose,
  });
  const signature = encode(
    new Uint8Array(await crypto.subtle.sign(ECDSA_SIGN, pair.signPrivateKey, encoder.encode(data))),
  );
  return v.parse(migrationProofSchema, { deviceId, signPublicKey, encryptPublicKey, signature });
}

export async function verifyLegacyAuthentication(
  proof: DeviceProof,
  challenge: string,
  purpose: "reauth" | "login",
) {
  if (!PQ_REVIEW || !v.safeParse(migrationProofSchema, proof).success) return false;
  try {
    return await verifyClassical(
      proof.signPublicKey,
      proof.signature,
      deviceProofTranscript({ ...proof, challenge, purpose }),
      false,
    );
  } catch {
    return false;
  }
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
  return verifyDeviceSignature(signPublicKey, signature, deviceProofTranscript(params));
}

export async function verifyDeviceSignature(
  publicKeyB64: string,
  signatureB64: string,
  transcript: string,
): Promise<boolean> {
  try {
    const parsedPub = v.parse(devicePublicKeySchema, publicKeyB64);
    v.parse(signatureSchema, signatureB64);
    if (PQ_REVIEW) {
      return (await loadPqSuite()).verifyComposite(
        decode(parsedPub),
        decode(signatureB64),
        encoder.encode(transcript),
      );
    }
    return await verifyClassical(parsedPub, signatureB64, transcript, false);
  } catch {
    return false;
  }
}

export async function signTranscript(
  signPrivateKey: CryptoKey,
  transcript: string,
  recovery = false,
): Promise<string> {
  if (PQ_REVIEW) {
    const signature = await (
      await loadPqSuite()
    ).signComposite(signPrivateKey, encoder.encode(transcript));
    return v.parse(signatureSchema, signature);
  }
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      recovery ? "Ed25519" : ECDSA_SIGN,
      signPrivateKey,
      encoder.encode(transcript),
    ),
  );
  return v.parse(signatureSchema, encode(sig));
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
  const { publicKey: ephemeralPublicKey, source } = await prepareGrant(
    params.targetEncryptPublicKey,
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
  const aesKey = await deriveGrantAesKey(source, aad);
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
  const signature = await signTranscript(
    params.approverSignKey,
    transcript,
    approverKind === "recovery",
  );
  return v.parse(deviceKeyGrantSchema, {
    id: grantId,
    targetDeviceId: params.targetDeviceId,
    approverDeviceId: params.approverDeviceId,
    approverKind,
    accessKeyVersion: params.accessKeyVersion,
    ephemeralPublicKey,
    wrappedKey,
    signature,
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
  if (
    !v.safeParse(deviceKeyGrantSchema, grant).success ||
    !v.safeParse(devicePublicKeySchema, targetSignPublicKey).success ||
    !v.safeParse(deviceEncryptionKeySchema, targetEncryptPublicKey).success
  ) {
    return false;
  }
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
  return verifyDeviceSignature(approverPublicKey, grant.signature, transcript);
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
    await openGrantSource(targetDevice.encryptPrivateKey, grant.ephemeralPublicKey),
    aad,
  );
  const raw = await open(aesKey, grant.wrappedKey, aad);
  if (raw.length === 32) return raw;
  raw.fill(0);
  throw new Error("保管庫の解除鍵の長さが不正です");
}

export async function deriveRecoveryAuthKeyPair(
  recoveryKey: string,
  userId: string,
): Promise<{ privateKey: CryptoKey; publicKey: string }> {
  if (PQ_REVIEW) {
    const seed = await deriveRecoverySeed(recoveryKey, userId, 2);
    const pq = await loadPqSuite();
    const privateKey = await pq.createRoot(seed);
    return { privateKey, publicKey: await pq.compositePublicKey(privateKey) };
  }
  return deriveLegacyRecoveryAuthKeyPair(recoveryKey, userId);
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
  return signTranscript(privateKey, transcript, true);
}

export async function signLegacyRecoveryChallenge(
  recoveryKey: string,
  userId: string,
  transcript: string,
): Promise<string> {
  const { privateKey } = await deriveLegacyRecoveryAuthKeyPair(recoveryKey, userId);
  return encode(new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey, encoder.encode(transcript))));
}

export async function verifyLegacyRecoverySignature(
  recoveryPublicKey: string,
  signature: string,
  transcript: string,
): Promise<boolean> {
  try {
    const parsedSignature = v.parse(legacySignature, signature);
    return await verifyClassical(recoveryPublicKey, parsedSignature, transcript, true);
  } catch {
    return false;
  }
}

export async function verifyRecoverySignature(
  recoveryPublicKey: string,
  signature: string,
  transcript: string,
): Promise<boolean> {
  if (PQ_REVIEW) return verifyDeviceSignature(recoveryPublicKey, signature, transcript);
  try {
    const parsedPub = v.parse(recoveryPublicKeySchema, recoveryPublicKey);
    return await verifyClassical(parsedPub, v.parse(signatureSchema, signature), transcript, true);
  } catch {
    return false;
  }
}
