import * as v from "valibot";
import { b64, credentialIdSchema, type Envelope, envelopeSchema, idSchema } from "./primitives";
import { checkedObject, checkedVariant } from "./validation";

export const accountLabelSchema = v.pipe(
  v.string(),
  v.trim(),
  v.maxLength(100, "表示名は100文字以内にしてください"),
  v.check(
    (value) =>
      Array.from(value).every((char) => {
        const code = char.codePointAt(0) ?? 0;
        return code >= 0x20 && code !== 0x7f;
      }),
    "表示名に使用できない制御文字が含まれています",
  ),
);

export const localPasskeyTransportSchema = v.picklist([
  "ble",
  "cable",
  "hybrid",
  "internal",
  "nfc",
  "smart-card",
  "usb",
]);

export const localPasskeySchema = checkedObject({
  id: credentialIdSchema,
  publicKey: v.pipe(b64, v.minLength(40), v.maxLength(1024)),
  algorithm: v.union([v.literal(-7), v.literal(-257), v.literal(-8)]),
  counter: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  name: v.pipe(v.string(), v.maxLength(100)),
  transports: v.array(localPasskeyTransportSchema),
  createdAt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  lastUsedAt: v.nullable(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
});
export type LocalPasskeyRecord = v.InferOutput<typeof localPasskeySchema>;

// A deployment selects one suite. A peer cannot negotiate a weaker one.
export const PQ_REVIEW =
  typeof import.meta.env === "object" &&
  (import.meta.env.MODE === "prod" || import.meta.env.MODE === "pq-review");
export const PQ_SUITE = "mlkem768-hkdf-sha256-aes256gcm-mldsa65-ed25519-sha512-v2";
const suite = PQ_REVIEW ? PQ_SUITE : 1;
export const MAX_PAIRING_LENGTH = PQ_REVIEW ? 4400 : 600;

const classicalKey = v.pipe(
  v.string(),
  v.minLength(40),
  v.maxLength(256),
  v.regex(/^[A-Za-z0-9_-]+$/),
);

// Exact unpadded base64url sizes, including zero padding bits.
export const devicePublicKeySchema = PQ_REVIEW
  ? v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{2645}[AQgw]$/))
  : classicalKey;
export const deviceEncryptionKeySchema = PQ_REVIEW
  ? v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1578}[AEIMQUYcgkosw048]$/))
  : classicalKey;
export const capsuleSchema = PQ_REVIEW
  ? v.pipe(v.string(), v.regex(/^VQ2_[A-Za-z0-9_-]{1450}[AEIMQUYcgkosw048]$/))
  : classicalKey;
export const signatureSchema = PQ_REVIEW
  ? v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{4497}[AQgw]$/))
  : v.pipe(v.string(), v.minLength(64), v.maxLength(160), v.regex(/^[A-Za-z0-9_-]+$/));

export const fingerprintSchema = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{43}$/));

export const approvalRequestSchema = checkedObject({
  userId: idSchema,
  deviceId: idSchema,
  fingerprint: fingerprintSchema,
  nonce: fingerprintSchema,
  method: v.optional(v.literal("oob")),
  manualSelected: v.optional(v.literal(true)),
});

// Legacy keys are visible only for revocation, migration, and direct reauthentication.
export const legacySpki = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{121}[AQgw]$/));
export const legacySignature = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{85}[AQgw]$/));
export const listedSigningKey = PQ_REVIEW
  ? v.union([devicePublicKeySchema, legacySpki])
  : devicePublicKeySchema;
export const listedEncryptionKey = PQ_REVIEW
  ? v.union([deviceEncryptionKeySchema, legacySpki])
  : deviceEncryptionKeySchema;
export const migrationProofSchema = checkedObject({
  deviceId: idSchema,
  signPublicKey: legacySpki,
  encryptPublicKey: legacySpki,
  signature: legacySignature,
});
const devicePinSchema = checkedObject({
  id: idSchema,
  signPublicKey: listedSigningKey,
  encryptPublicKey: listedEncryptionKey,
  keyFingerprint: fingerprintSchema,
});

export const deviceTrustSchema = checkedObject({
  pins: v.array(devicePinSchema),
  pendingPins: v.optional(v.array(devicePinSchema)),
  revoked: v.array(idSchema),
});

export const recoveryPublicKeySchema = PQ_REVIEW
  ? devicePublicKeySchema
  : v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{43}$/));

export const deviceStatusSchema = v.picklist(["pending", "approved", "revoked", "rejected"]);

export const passkeyDeviceTypeSchema = v.nullable(v.picklist(["singleDevice", "multiDevice"]));

const deviceProofPurposeSchema = v.picklist([
  "register",
  "login",
  "reauth",
  "device-grant",
  "workspace-grant",
  "device-approval-request",
  "device-recover",
  "device-enroll",
  "register-recovery",
  "change-recovery",
]);
export type DeviceProofPurpose = v.InferOutput<typeof deviceProofPurposeSchema>;

export const deviceProofSchema = checkedObject({
  deviceId: idSchema,
  signPublicKey: devicePublicKeySchema,
  encryptPublicKey: deviceEncryptionKeySchema,
  signature: signatureSchema,
});
export type DeviceProof = v.InferOutput<typeof deviceProofSchema>;

export const deviceKeyGrantSchema = checkedObject({
  id: idSchema,
  targetDeviceId: idSchema,
  approverDeviceId: idSchema,
  approverKind: v.picklist(["device", "recovery"]),
  accessKeyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  ephemeralPublicKey: capsuleSchema,
  wrappedKey: envelopeSchema,
  signature: signatureSchema,
  createdAt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});
export type DeviceKeyGrant = v.InferOutput<typeof deviceKeyGrantSchema>;

export const deviceGrantClaimResponseSchema = checkedObject({
  grant: deviceKeyGrantSchema,
  approverSignPublicKey: v.nullable(devicePublicKeySchema),
  recoveryPublicKey: v.nullable(recoveryPublicKeySchema),
  targetSignPublicKey: devicePublicKeySchema,
  targetEncryptPublicKey: deviceEncryptionKeySchema,
});
export type DeviceGrantClaimResponse = v.InferOutput<typeof deviceGrantClaimResponseSchema>;

export const deviceChallengeSchema = checkedObject({
  challenge: v.pipe(v.string(), v.minLength(1)),
  deviceId: idSchema,
  enrollDeviceKey: v.optional(v.boolean()),
  minimumSuite: v.optional(v.union([v.literal(1), v.literal(2)])),
  recoverySuite: v.optional(v.union([v.literal(1), v.literal(2)])),
});

export const passkeyRevokeResponseSchema = checkedObject({
  ok: v.optional(v.literal(true)),
  sessionEnded: v.optional(v.boolean()),
});

export const deviceRecoverResponseSchema = checkedObject({
  approved: v.literal(true),
  revokedOtherDevices: v.boolean(),
});

export const deviceSocketMessageSchema = checkedVariant("type", [
  v.object({
    type: v.literal("status"),
    role: v.picklist(["approved", "pending"]),
    hasPending: v.optional(v.boolean()),
    status: v.optional(deviceStatusSchema),
  }),
  v.object({
    type: v.literal("devices"),
    hasPending: v.boolean(),
  }),
  v.object({
    type: v.literal("approval"),
    status: v.picklist(["approved", "rejected", "revoked"]),
  }),
]);
export type DeviceSocketMessage = v.InferOutput<typeof deviceSocketMessageSchema>;

const VERIFICATION_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function formatVerificationCode(fingerprint: string): string {
  const parsed = v.parse(fingerprintSchema, fingerprint);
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
  return JSON.stringify([
    "veylo",
    suite,
    "device-binding",
    deviceId,
    signPublicKey,
    encryptPublicKey,
  ]);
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
    suite,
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
    suite,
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
    suite,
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
    suite,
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
    suite,
    "register-recovery",
    input.challenge,
    input.userId,
    input.deviceId,
    input.recoveryPublicKey,
  ]);
}

export const migrationWorkspaceSchema = checkedObject({
  checkpointDigest: v.optional(fingerprintSchema),
  id: idSchema,
  keyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
});
export type MigrationWorkspace = v.InferOutput<typeof migrationWorkspaceSchema>;
export const migrationPeerSchema = checkedObject({
  deviceId: idSchema,
  previousSignPublicKey: legacySpki,
  previousEncryptPublicKey: legacySpki,
  signPublicKey: devicePublicKeySchema,
  encryptPublicKey: deviceEncryptionKeySchema,
  expiresAt: v.pipe(v.number(), v.safeInteger()),
  legacySignature,
  signature: signatureSchema,
});
export type MigrationPeer = v.InferOutput<typeof migrationPeerSchema>;
