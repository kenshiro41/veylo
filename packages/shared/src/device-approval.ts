import * as v from "valibot";
import { devicePublicKeySchema } from "./device-auth";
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
    targetEncryptPublicKey: devicePublicKeySchema,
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
