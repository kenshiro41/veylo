import * as v from "valibot";
import {
  capsuleSchema,
  legacySpki,
  legacySignature,
  PQ_REVIEW,
  PQ_SUITE,
  deviceEncryptionKeySchema,
  devicePublicKeySchema,
  fingerprintSchema,
  signatureSchema,
} from "./device-auth";
import { keyHistoryDigestSchema } from "./key-history";
import { envelopeSchema, idSchema } from "./primitives";
import { checkedObject } from "./validation";

export const CLASSICAL_SUITE = "ecdh-p256-hkdf-sha256-aes256gcm-ecdsa-p256-v1";
export const WORKSPACE_GRANT_SUITE: typeof PQ_SUITE | typeof CLASSICAL_SUITE = PQ_REVIEW
  ? PQ_SUITE
  : CLASSICAL_SUITE;
export const MAX_WORKSPACE_ROTATION_DEVICES = 64;
const workspaceGrantSuiteSchema = v.literal(WORKSPACE_GRANT_SUITE);

export const workspaceRoleSchema = v.picklist(["viewer", "editor"]);
export type WorkspaceRole = v.InferOutput<typeof workspaceRoleSchema>;

const workspaceCheckpointMemberSchema = checkedObject({
  membershipId: idSchema,
  userId: idSchema,
  role: workspaceRoleSchema,
});

export const workspaceRecipientDeviceSchema = checkedObject({
  membershipId: idSchema,
  userId: idSchema,
  role: workspaceRoleSchema,
  deviceId: idSchema,
  keyFingerprint: fingerprintSchema,
  signPublicKey: devicePublicKeySchema,
  encryptPublicKey: deviceEncryptionKeySchema,
});
export type WorkspaceRecipientDevice = v.InferOutput<typeof workspaceRecipientDeviceSchema>;

export const workspaceOfferSchema = checkedObject({
  workspaceId: idSchema,
  previousCheckpointDigest: fingerprintSchema,
  ownerId: idSchema,
  ownerDeviceId: idSchema,
  ownerKeyFingerprint: fingerprintSchema,
  role: workspaceRoleSchema,
  requestId: idSchema,
  nonce: idSchema,
  expiresAt: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
});
export type WorkspaceOffer = v.InferOutput<typeof workspaceOfferSchema>;

const responseSchema = checkedObject({
  offer: workspaceOfferSchema,
  recipient: workspaceRecipientDeviceSchema,
  signature: signatureSchema,
});
export const workspaceAdmissionSchema = checkedObject({
  ...responseSchema.pipe[1].entries,
  additional: v.optional(
    v.pipe(v.array(responseSchema), v.maxLength(MAX_WORKSPACE_ROTATION_DEVICES - 1)),
  ),
});
export type WorkspaceAdmission = v.InferOutput<typeof workspaceAdmissionSchema>;

export function admissionResponses(admission?: WorkspaceAdmission) {
  if (!admission) return [];
  const { additional, ...first } = admission;
  return [first, ...(additional ?? [])];
}

export function parseAdmissionResponses(input: string) {
  const lines = input.trim().split(/\r?\n/);
  if (lines.length > MAX_WORKSPACE_ROTATION_DEVICES) throw new Error("配布先が多すぎます");
  const [first, ...additional] = lines.map((line) => v.parse(responseSchema, JSON.parse(line)));
  return v.parse(workspaceAdmissionSchema, additional.length ? { ...first, additional } : first);
}

export const workspaceCheckpointBodySchema = checkedObject({
  v: v.literal(1),
  suite: workspaceGrantSuiteSchema,
  workspaceId: idSchema,
  ownerId: idSchema,
  ownerDeviceId: idSchema,
  ownerSignPublicKey: devicePublicKeySchema,
  ownerEncryptPublicKey: deviceEncryptionKeySchema,
  ownerKeyFingerprint: fingerprintSchema,
  keyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(2)),
  historyDigest: keyHistoryDigestSchema,
  previousCheckpointDigest: v.optional(v.nullable(fingerprintSchema)),
  migrationSignature: v.optional(PQ_REVIEW ? legacySignature : v.never()),
  ownerReset: v.optional(v.literal(true)),
  admission: v.optional(workspaceAdmissionSchema),
  retiredDeviceIds: v.optional(v.pipe(v.array(idSchema), v.maxLength(4096))),
  rotationId: idSchema,
  metadata: envelopeSchema,
  removedMembershipIds: v.pipe(v.array(idSchema), v.maxLength(256)),
  members: v.pipe(
    v.array(workspaceCheckpointMemberSchema),
    v.maxLength(MAX_WORKSPACE_ROTATION_DEVICES),
  ),
  recipients: v.pipe(
    v.array(workspaceRecipientDeviceSchema),
    v.maxLength(MAX_WORKSPACE_ROTATION_DEVICES),
  ),
  rotatedAt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});
export type WorkspaceCheckpointBody = v.InferOutput<typeof workspaceCheckpointBodySchema>;

export const workspaceCheckpointSchema = checkedObject({
  ...workspaceCheckpointBodySchema.pipe[1].entries,
  signature: signatureSchema,
});
export type WorkspaceCheckpoint = v.InferOutput<typeof workspaceCheckpointSchema>;

// Historical reads only. New requests and grants always use the current suite.
const oldRecipient = checkedObject({
  ...workspaceRecipientDeviceSchema.pipe[1].entries,
  signPublicKey: legacySpki,
  encryptPublicKey: legacySpki,
});
const oldResponse = checkedObject({
  offer: workspaceOfferSchema,
  recipient: oldRecipient,
  signature: legacySignature,
});
const oldAdmission = checkedObject({
  ...oldResponse.pipe[1].entries,
  additional: v.optional(
    v.pipe(v.array(oldResponse), v.maxLength(MAX_WORKSPACE_ROTATION_DEVICES - 1)),
  ),
});
export const historicalCheckpointSchema = PQ_REVIEW
  ? v.union([
      workspaceCheckpointSchema,
      checkedObject({
        ...workspaceCheckpointSchema.pipe[1].entries,
        suite: v.literal(CLASSICAL_SUITE),
        ownerSignPublicKey: legacySpki,
        ownerEncryptPublicKey: legacySpki,
        migrationSignature: v.optional(v.never()),
        admission: v.optional(oldAdmission),
        recipients: v.pipe(v.array(oldRecipient), v.maxLength(MAX_WORKSPACE_ROTATION_DEVICES)),
        signature: legacySignature,
      }),
    ])
  : workspaceCheckpointSchema;

export const workspaceGrantPayloadSchema = checkedObject({
  id: idSchema,
  suite: workspaceGrantSuiteSchema,
  workspaceId: idSchema,
  keyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(2)),
  historyDigest: v.nullable(keyHistoryDigestSchema),
  membershipId: idSchema,
  targetUserId: idSchema,
  targetDeviceId: idSchema,
  targetKeyFingerprint: fingerprintSchema,
  approverDeviceId: idSchema,
  approverSignPublicKey: devicePublicKeySchema,
  approverKeyFingerprint: fingerprintSchema,
  ephemeralPublicKey: capsuleSchema,
  wrappedKey: envelopeSchema,
  signature: signatureSchema,
  createdAt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});
export const workspaceKeyGrantSchema = checkedObject({
  ...workspaceGrantPayloadSchema.pipe[1].entries,
  checkpoint: workspaceCheckpointSchema,
});
export type WorkspaceGrantPayload = v.InferOutput<typeof workspaceGrantPayloadSchema>;
export type WorkspaceKeyGrant = v.InferOutput<typeof workspaceKeyGrantSchema>;

export const workspaceRotateResponseSchema = checkedObject({
  ok: v.literal(true),
  replayed: v.boolean(),
});

export const workspaceKeyGrantResponseSchema = checkedObject({
  grant: workspaceKeyGrantSchema,
});

export function workspaceCheckpointTranscript(checkpoint: WorkspaceCheckpointBody): string {
  const members = checkpoint.members
    .toSorted((a, b) => a.membershipId.localeCompare(b.membershipId, "en"))
    .map((m) => [m.membershipId, m.userId, m.role]);
  const recipients = checkpoint.recipients
    .toSorted((a, b) =>
      a.membershipId === b.membershipId
        ? a.deviceId.localeCompare(b.deviceId, "en")
        : a.membershipId.localeCompare(b.membershipId, "en"),
    )
    .map((r) => [
      r.membershipId,
      r.userId,
      r.role,
      r.deviceId,
      r.keyFingerprint,
      r.signPublicKey,
      r.encryptPublicKey,
    ]);
  return JSON.stringify([
    "veylo-workspace-checkpoint",
    checkpoint.v,
    checkpoint.suite,
    checkpoint.workspaceId,
    checkpoint.ownerId,
    checkpoint.ownerDeviceId,
    checkpoint.ownerSignPublicKey,
    checkpoint.ownerEncryptPublicKey,
    checkpoint.ownerKeyFingerprint,
    checkpoint.keyVersion,
    checkpoint.historyDigest,
    checkpoint.rotationId,
    [checkpoint.metadata.v, checkpoint.metadata.iv, checkpoint.metadata.data],
    checkpoint.removedMembershipIds.toSorted(),
    members,
    recipients,
    checkpoint.rotatedAt,
    checkpoint.previousCheckpointDigest ?? null,
    (checkpoint.retiredDeviceIds ?? []).toSorted(),
    ...(checkpoint.ownerReset ? ["owner-reset"] : []),
    ...(checkpoint.migrationSignature ? ["migrate-suite", checkpoint.migrationSignature] : []),
    ...(checkpoint.admission
      ? [
          v.parse(
            PQ_REVIEW && checkpoint.suite === CLASSICAL_SUITE
              ? oldAdmission
              : workspaceAdmissionSchema,
            checkpoint.admission,
          ),
        ]
      : []),
  ]);
}

export function workspaceGrantAAD(params: {
  suite: WorkspaceKeyGrant["suite"];
  workspaceId: string;
  keyVersion: number;
  historyDigest: string | null;
  membershipId: string;
  targetUserId: string;
  targetDeviceId: string;
  targetKeyFingerprint: string;
  approverDeviceId: string;
  approverSignPublicKey: string;
  approverKeyFingerprint: string;
  ephemeralPublicKey: string;
  checkpointDigest: string;
}): string {
  return JSON.stringify([
    "veylo-workspace-grant-aad",
    params.suite,
    params.workspaceId,
    params.keyVersion,
    params.historyDigest,
    params.membershipId,
    params.targetUserId,
    params.targetDeviceId,
    params.targetKeyFingerprint,
    params.approverDeviceId,
    params.approverSignPublicKey,
    params.approverKeyFingerprint,
    params.ephemeralPublicKey,
    params.checkpointDigest,
  ]);
}

export function workspaceGrantSignTranscript(
  grant: Omit<WorkspaceKeyGrant, "checkpoint" | "signature">,
  checkpointDigest: string,
): string {
  return JSON.stringify([
    "veylo-workspace-grant-sign",
    grant.id,
    grant.suite,
    grant.workspaceId,
    grant.keyVersion,
    grant.historyDigest,
    grant.membershipId,
    grant.targetUserId,
    grant.targetDeviceId,
    grant.targetKeyFingerprint,
    grant.approverDeviceId,
    grant.approverSignPublicKey,
    grant.approverKeyFingerprint,
    grant.ephemeralPublicKey,
    grant.wrappedKey.v,
    grant.wrappedKey.iv,
    grant.wrappedKey.data,
    checkpointDigest,
    grant.createdAt,
  ]);
}
