import * as v from "valibot";
import {
  deviceStatusSchema,
  fingerprintSchema,
  listedEncryptionKey,
  listedSigningKey,
} from "./device-auth";
import {
  accountAvatarRefEnvelopeSchema,
  accountDisplayNameEnvelopeSchema,
  idSchema,
} from "./primitives";
import { checkedObject } from "./validation";

const generationSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(1));

export const compromiseStatusSchema = v.nullable(
  checkedObject({
    userId: idSchema,
    recoveryVersion: generationSchema,
    requiredRecoveryVersion: generationSchema,
    personalComplete: v.boolean(),
    workspaces: v.array(
      checkedObject({
        id: idSchema,
        owner: v.boolean(),
        requiredKeyVersion: generationSchema,
        keyVersion: v.nullable(generationSchema),
        complete: v.boolean(),
      }),
    ),
  }),
);
export type CompromiseStatus = v.InferOutput<typeof compromiseStatusSchema>;

export const deviceSchema = checkedObject({
  id: idSchema,
  name: v.pipe(v.string(), v.maxLength(100)),
  status: deviceStatusSchema,
  createdAt: v.pipe(v.number(), v.finite()),
  lastSeenAt: v.pipe(v.number(), v.finite()),
  signPublicKey: v.optional(v.nullable(listedSigningKey)),
  encryptPublicKey: v.optional(v.nullable(listedEncryptionKey)),
  keyFingerprint: v.optional(v.nullable(fingerprintSchema)),
  approvedAt: v.optional(v.nullable(v.pipe(v.number(), v.finite()))),
  approvedByDeviceId: v.optional(v.nullable(idSchema)),
  sessionCount: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
});
export type Device = v.InferOutput<typeof deviceSchema>;

export const SESSION_ACTIVITY_INTERVAL = 5 * 60 * 1000;

export const sessionSchema = checkedObject({
  approved: v.boolean(),
  userId: idSchema,
  deviceId: idSchema,
  deviceName: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(100)))),
  deviceKeyEnrolled: v.optional(v.boolean()),
  hasGrant: v.optional(v.boolean()),
  hasRecoveryKey: v.optional(v.boolean()),
  keyFingerprint: v.optional(v.nullable(fingerprintSchema)),
  encryptedDisplayName: v.optional(v.nullable(accountDisplayNameEnvelopeSchema)),
  encryptedAvatar: v.optional(v.nullable(accountAvatarRefEnvelopeSchema)),
  rpId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(255))),
});
export type Session = v.InferOutput<typeof sessionSchema>;
