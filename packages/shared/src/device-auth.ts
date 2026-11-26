import { checkedObject, checkedVariant } from "./validation";
import * as vb from "valibot";
import { type Envelope, envelopeSchema, idSchema } from "./primitives";

export const devicePublicKeySchema = vb.pipe(vb.string(), vb.minLength(40), vb.maxLength(256), vb.regex(/^[A-Za-z0-9_-]+$/));

export const signatureSchema = vb.pipe(vb.string(), vb.minLength(64), vb.maxLength(160), vb.regex(/^[A-Za-z0-9_-]+$/));

export const fingerprintSchema = vb.pipe(vb.string(), vb.regex(/^[A-Za-z0-9_-]{43}$/));

export const approvalRequestSchema = checkedObject({
  userId: idSchema,
  deviceId: idSchema,
  fingerprint: fingerprintSchema,
  nonce: fingerprintSchema,
});

const devicePinSchema = checkedObject({
  id: idSchema,
  signPublicKey: devicePublicKeySchema,
  encryptPublicKey: devicePublicKeySchema,
  keyFingerprint: fingerprintSchema,
});

export const deviceTrustSchema = checkedObject({
  pins: vb.array(devicePinSchema),
  revoked: vb.array(idSchema),
});

export const recoveryPublicKeySchema = vb.pipe(vb.string(), vb.regex(/^[A-Za-z0-9_-]{43}$/));

export const deviceStatusSchema = vb.picklist(["pending", "approved", "revoked", "rejected"]);
export type DeviceStatus = vb.InferOutput<typeof deviceStatusSchema>;

export const passkeyDeviceTypeSchema = vb.nullable(vb.picklist(["singleDevice", "multiDevice"]));
export type PasskeyDeviceType = vb.InferOutput<typeof passkeyDeviceTypeSchema>;

export const deviceProofPurposeSchema = vb.picklist([
  "register",
  "login",
  "reauth",
  "device-grant",
  "device-recover",
  "device-enroll",
  "register-recovery",
]);
export type DeviceProofPurpose = vb.InferOutput<typeof deviceProofPurposeSchema>;

export const deviceProofSchema = checkedObject({
  deviceId: idSchema,
  signPublicKey: devicePublicKeySchema,
  encryptPublicKey: devicePublicKeySchema,
  signature: signatureSchema,
});
export type DeviceProof = vb.InferOutput<typeof deviceProofSchema>;

export const deviceKeyGrantSchema = checkedObject({
  id: idSchema,
  targetDeviceId: idSchema,
  approverDeviceId: idSchema,
  approverKind: vb.picklist(["device", "recovery"]),
  accessKeyVersion: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1)),
  ephemeralPublicKey: devicePublicKeySchema,
  wrappedKey: envelopeSchema,
  signature: signatureSchema,
  createdAt: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(0)),
});
export type DeviceKeyGrant = vb.InferOutput<typeof deviceKeyGrantSchema>;

export const deviceGrantClaimResponseSchema = checkedObject({
  grant: deviceKeyGrantSchema,
  approverSignPublicKey: vb.nullable(devicePublicKeySchema),
  recoveryPublicKey: vb.nullable(recoveryPublicKeySchema),
  targetSignPublicKey: devicePublicKeySchema,
  targetEncryptPublicKey: devicePublicKeySchema,
});
export type DeviceGrantClaimResponse = vb.InferOutput<typeof deviceGrantClaimResponseSchema>;

export const deviceChallengeSchema = checkedObject({
  challenge: vb.pipe(vb.string(), vb.minLength(1)),
  deviceId: idSchema,
  enrollDeviceKey: vb.optional(vb.boolean()),
});
export type DeviceChallenge = vb.InferOutput<typeof deviceChallengeSchema>;

export const passkeyRevokeResponseSchema = checkedObject({
  ok: vb.optional(vb.literal(true)),
  sessionEnded: vb.optional(vb.boolean()),
});
export type PasskeyRevokeResponse = vb.InferOutput<typeof passkeyRevokeResponseSchema>;

export const deviceRecoverResponseSchema = checkedObject({
  approved: vb.literal(true),
  revokedOtherDevices: vb.boolean(),
});
export type DeviceRecoverResponse = vb.InferOutput<typeof deviceRecoverResponseSchema>;

export const deviceSocketMessageSchema = checkedVariant("type", [
  vb.object({
    type: vb.literal("status"),
    role: vb.picklist(["approved", "pending"]),
    hasPending: vb.optional(vb.boolean()),
    status: vb.optional(deviceStatusSchema),
  }),
  vb.object({
    type: vb.literal("devices"),
    hasPending: vb.boolean(),
  }),
  vb.object({
    type: vb.literal("approval"),
    status: vb.picklist(["approved", "rejected", "revoked"]),
  }),
]);
export type DeviceSocketMessage = vb.InferOutput<typeof deviceSocketMessageSchema>;

const VERIFICATION_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function formatVerificationCode(fingerprint: string): string {
  const parsed = vb.parse(fingerprintSchema, fingerprint);
  const bin = atob(parsed.replace(/-/g, "+").replace(/_/g, "/"));
  let bits = 0;
  let value = 0;
  let out = "";
  for (let i = 0; i < 10; i++) {
    value = (value << 8) | bin.charCodeAt(i);
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += VERIFICATION_ALPHABET[(value >>> bits) & 31];
    }
  }
  return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}`;
}

export function normalizeVerificationCode(input: string): string {
  return input
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

export function deviceBindingTranscript(
  deviceId: string,
  signPublicKey: string,
  encryptPublicKey: string,
): string {
  return JSON.stringify(["veylo", 1, "device-binding", deviceId, signPublicKey, encryptPublicKey]);
}

export function deviceProofTranscript(input: {
  purpose: DeviceProofPurpose;
  challenge: string;
  deviceId: string;
  signPublicKey: string;
  encryptPublicKey: string;
}): string {
  return JSON.stringify([
    "veylo",
    1,
    "device-proof",
    input.purpose,
    input.challenge,
    input.deviceId,
    input.signPublicKey,
    input.encryptPublicKey,
  ]);
}

export function deviceGrantAAD(input: {
  grantId: string;
  userId: string;
  approverDeviceId: string;
  approverKind: "device" | "recovery";
  approverSignPublicKey: string;
  targetDeviceId: string;
  ephemeralPublicKey: string;
  targetSignPublicKey: string;
  targetEncryptPublicKey: string;
  accessKeyVersion: number;
}): string {
  return JSON.stringify([
    "veylo",
    1,
    "device-grant-aad",
    input.grantId,
    input.userId,
    input.approverDeviceId,
    input.approverKind,
    input.approverSignPublicKey,
    input.targetDeviceId,
    input.ephemeralPublicKey,
    input.targetSignPublicKey,
    input.targetEncryptPublicKey,
    input.accessKeyVersion,
  ]);
}

export function deviceGrantSignTranscript(input: {
  grantId: string;
  userId: string;
  approverDeviceId: string;
  approverKind: "device" | "recovery";
  approverSignPublicKey: string;
  targetDeviceId: string;
  targetSignPublicKey: string;
  targetEncryptPublicKey: string;
  ephemeralPublicKey: string;
  wrappedKey: Envelope;
  accessKeyVersion: number;
  createdAt: number;
}): string {
  return JSON.stringify([
    "veylo",
    1,
    "device-grant-sig",
    input.grantId,
    input.userId,
    input.approverDeviceId,
    input.approverKind,
    input.approverSignPublicKey,
    input.targetDeviceId,
    input.targetSignPublicKey,
    input.targetEncryptPublicKey,
    input.ephemeralPublicKey,
    input.wrappedKey.v,
    input.wrappedKey.iv,
    input.wrappedKey.data,
    input.accessKeyVersion,
    input.createdAt,
  ]);
}

export function deviceRecoveryTranscript(input: {
  challenge: string;
  userId: string;
  deviceId: string;
  signPublicKey: string;
  encryptPublicKey: string;
  revokeOtherDevices: boolean;
}): string {
  return JSON.stringify([
    "veylo",
    1,
    "device-recover",
    input.challenge,
    input.userId,
    input.deviceId,
    input.signPublicKey,
    input.encryptPublicKey,
    input.revokeOtherDevices,
  ]);
}

export function recoveryRegistrationTranscript(input: {
  challenge: string;
  userId: string;
  deviceId: string;
  recoveryPublicKey: string;
}): string {
  return JSON.stringify([
    "veylo",
    1,
    "register-recovery",
    input.challenge,
    input.userId,
    input.deviceId,
    input.recoveryPublicKey,
  ]);
}
