import { z } from "zod";
import { type Envelope, envelopeSchema, idSchema } from "./primitives";

export const devicePublicKeySchema = z
  .string()
  .min(40)
  .max(256)
  .regex(/^[A-Za-z0-9_-]+$/);

export const signatureSchema = z
  .string()
  .min(64)
  .max(160)
  .regex(/^[A-Za-z0-9_-]+$/);

export const fingerprintSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const approvalRequestSchema = z.object({
  userId: idSchema,
  deviceId: idSchema,
  fingerprint: fingerprintSchema,
  nonce: fingerprintSchema,
});

const devicePinSchema = z.object({
  id: idSchema,
  signPublicKey: devicePublicKeySchema,
  encryptPublicKey: devicePublicKeySchema,
  keyFingerprint: fingerprintSchema,
});

export const deviceTrustSchema = z.object({
  pins: z.array(devicePinSchema),
  revoked: z.array(idSchema),
});

export const recoveryPublicKeySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const deviceStatusSchema = z.enum(["pending", "approved", "revoked", "rejected"]);
export type DeviceStatus = z.infer<typeof deviceStatusSchema>;

export const passkeyDeviceTypeSchema = z.enum(["singleDevice", "multiDevice"]).nullable();
export type PasskeyDeviceType = z.infer<typeof passkeyDeviceTypeSchema>;

export const deviceProofPurposeSchema = z.enum([
  "register",
  "login",
  "reauth",
  "device-grant",
  "device-recover",
  "device-enroll",
  "register-recovery",
]);
export type DeviceProofPurpose = z.infer<typeof deviceProofPurposeSchema>;

export const deviceProofSchema = z.object({
  deviceId: idSchema,
  signPublicKey: devicePublicKeySchema,
  encryptPublicKey: devicePublicKeySchema,
  signature: signatureSchema,
});
export type DeviceProof = z.infer<typeof deviceProofSchema>;

export const deviceKeyGrantSchema = z.object({
  id: idSchema,
  targetDeviceId: idSchema,
  approverDeviceId: idSchema,
  approverKind: z.enum(["device", "recovery"]),
  accessKeyVersion: z.number().int().positive(),
  ephemeralPublicKey: devicePublicKeySchema,
  wrappedKey: envelopeSchema,
  signature: signatureSchema,
  createdAt: z.number().int().nonnegative(),
});
export type DeviceKeyGrant = z.infer<typeof deviceKeyGrantSchema>;

export const deviceGrantClaimResponseSchema = z.object({
  grant: deviceKeyGrantSchema,
  approverSignPublicKey: devicePublicKeySchema.nullable(),
  recoveryPublicKey: recoveryPublicKeySchema.nullable(),
  targetSignPublicKey: devicePublicKeySchema,
  targetEncryptPublicKey: devicePublicKeySchema,
});
export type DeviceGrantClaimResponse = z.infer<typeof deviceGrantClaimResponseSchema>;

export const deviceChallengeSchema = z.object({
  challenge: z.string().min(1),
  deviceId: idSchema,
  enrollDeviceKey: z.boolean().optional(),
});
export type DeviceChallenge = z.infer<typeof deviceChallengeSchema>;

export const passkeyRevokeResponseSchema = z.object({
  ok: z.literal(true).optional(),
  sessionEnded: z.boolean().optional(),
});
export type PasskeyRevokeResponse = z.infer<typeof passkeyRevokeResponseSchema>;

export const deviceRecoverResponseSchema = z.object({
  approved: z.literal(true),
  revokedOtherDevices: z.boolean(),
});
export type DeviceRecoverResponse = z.infer<typeof deviceRecoverResponseSchema>;

export const deviceSocketMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("status"),
    role: z.enum(["approved", "pending"]),
    hasPending: z.boolean().optional(),
    status: deviceStatusSchema.optional(),
  }),
  z.object({
    type: z.literal("devices"),
    hasPending: z.boolean(),
  }),
  z.object({
    type: z.literal("approval"),
    status: z.enum(["approved", "rejected", "revoked"]),
  }),
]);
export type DeviceSocketMessage = z.infer<typeof deviceSocketMessageSchema>;

const VERIFICATION_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function formatVerificationCode(fingerprint: string): string {
  const parsed = fingerprintSchema.parse(fingerprint);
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
