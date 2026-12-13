import * as v from "valibot";
import { deviceProofSchema, devicePublicKeySchema, deviceEncryptionKeySchema } from "./device-auth";
import { idSchema } from "./primitives";
import { checkedStrictObject } from "./validation";

export const approvalLifetimeMs = 300_000;

// A 32-byte value has exactly 43 unpadded characters and two zero trailing bits.
export const approvalBytesSchema = v.pipe(
  v.string(),
  v.regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/),
);

const timestamp = v.pipe(v.number(), v.safeInteger(), v.minValue(0));

export const oobApprovalRequestSchema = v.pipe(
  checkedStrictObject({
    version: v.literal(2),
    method: v.literal("oob"),
    requestId: approvalBytesSchema,
    userId: idSchema,
    targetDeviceId: idSchema,
    targetSignPublicKey: devicePublicKeySchema,
    targetEncryptPublicKey: deviceEncryptionKeySchema,
    targetFingerprint: approvalBytesSchema,
    issuedAt: timestamp,
    expiresAt: timestamp,
  }),
  v.check(({ issuedAt, expiresAt }) => expiresAt - issuedAt === approvalLifetimeMs),
);
export type OobApprovalRequest = v.InferOutput<typeof oobApprovalRequestSchema>;

export const oobApprovalPayloadSchema = checkedStrictObject({
  requestId: approvalBytesSchema,
  secret: approvalBytesSchema,
});
export type OobApprovalPayload = v.InferOutput<typeof oobApprovalPayloadSchema>;

export const oobApprovalOptionsSchema = checkedStrictObject({
  challenge: v.pipe(v.string(), v.minLength(1)),
  deviceId: idSchema,
  previousRequestId: v.nullable(approvalBytesSchema),
});

export const oobApprovalRegistrationSchema = checkedStrictObject({
  previousRequestId: v.nullable(approvalBytesSchema),
  request: oobApprovalRequestSchema,
  requestMac: approvalBytesSchema,
  deviceProof: deviceProofSchema,
});
export type OobApprovalRegistration = v.InferOutput<typeof oobApprovalRegistrationSchema>;

export const oobApprovalRecordSchema = checkedStrictObject({
  request: oobApprovalRequestSchema,
  requestMac: approvalBytesSchema,
});

export const oobApprovalCancellationSchema = checkedStrictObject({
  requestId: approvalBytesSchema,
  deviceProof: deviceProofSchema,
});

export const oobApprovalCommitSchema = checkedStrictObject({
  requestId: approvalBytesSchema,
  confirmationMac: approvalBytesSchema,
  approverEncryptPublicKey: deviceEncryptionKeySchema,
  bundleVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
});
export type OobApprovalCommit = v.InferOutput<typeof oobApprovalCommitSchema>;

export const oobApprovalReceiptSchema = checkedStrictObject({
  ...oobApprovalCommitSchema.pipe[1].entries,
  grantId: idSchema,
});
export type OobApprovalReceipt = v.InferOutput<typeof oobApprovalReceiptSchema>;

export function approvalRegistrationChallenge(
  challenge: string,
  input: Omit<OobApprovalRegistration, "deviceProof">,
) {
  return JSON.stringify([
    "veylo:device-approval-registration:2",
    challenge,
    input.previousRequestId,
    v.parse(oobApprovalRequestSchema, input.request),
    input.requestMac,
  ]);
}

export function approvalCancellationChallenge(challenge: string, requestId: string) {
  return JSON.stringify(["veylo:device-approval-cancellation:2", challenge, requestId]);
}
