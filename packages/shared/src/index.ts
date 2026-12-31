import * as v from "valibot";
import { confirmedBackupVersionsSchema, pendingBackupPagesSchema } from "./backup-state";
import {
  listedEncryptionKey,
  listedSigningKey,
  deviceStatusSchema,
  fingerprintSchema,
} from "./device-auth";
import { keyBundleSchema } from "./key-bundle";
import { keyHistorySegmentSchema, MAX_LEGACY_KEYS } from "./key-history";
import {
  accountAvatarRefEnvelopeSchema,
  accountDisplayNameEnvelopeSchema,
  b64,
  envelopeSchema,
  idSchema,
  workspaceProfileEnvelopeSchema,
} from "./primitives";
import { checkedObject, checkedVariant } from "./validation";
import { workspaceRoleSchema } from "./workspace-grants";
export * from "./primitives";
export * from "./device-auth";
export * from "./device-approval";
export {
  WORKSPACE_GRANT_SUITE,
  CLASSICAL_SUITE,
  historicalCheckpointSchema,
  type WorkspaceGrantPayload,
  admissionResponses,
  parseAdmissionResponses,
  workspaceAdmissionSchema,
  type WorkspaceAdmission,
  workspaceOfferSchema,
  type WorkspaceOffer,
  workspaceCheckpointBodySchema,
  workspaceCheckpointSchema,
  workspaceKeyGrantResponseSchema,
  workspaceKeyGrantSchema,
  workspaceRecipientDeviceSchema,
  workspaceRoleSchema,
  workspaceRotateResponseSchema,
  workspaceCheckpointTranscript,
  workspaceGrantAAD,
  workspaceGrantSignTranscript,
  type WorkspaceCheckpoint,
  type WorkspaceCheckpointBody,
  type WorkspaceKeyGrant,
  type WorkspaceRecipientDevice,
  type WorkspaceRole,
} from "./workspace-grants";
export {
  kdfSchema,
  keyBundleSchema,
  vaultKeySchema,
  recoveryChangeTranscript,
  ownerRecoverySchema,
  ownerRecoveryTranscript,
  type OwnerRecoveryWrap,
  preservesPasskeyAccess,
  preservesRecoveryKeys,
  type KeyBundle,
} from "./key-bundle";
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
export const pageMetadataSchema = checkedObject({
  purged: v.optional(v.literal(true)),
  ...envelopeSchema.pipe[1].entries,
  data: v.pipe(b64, v.maxLength(8192)),
});
export const encryptedItemSchema = checkedObject({
  id: idSchema,
  vaultId: idSchema,
  revisionId: idSchema,
  cryptoVersion: v.literal(1),
  keyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  updatedAt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  deleted: v.boolean(),
  navigation: v.optional(pageMetadataSchema),
  wrappedKey: envelopeSchema,
  content: checkedObject({
    ...envelopeSchema.pipe[1].entries,
    data: v.pipe(
      b64,
      v.maxLength(1_000_000, "ページが大きすぎます。複数のページに分けてください。"),
    ),
  }),
});
export type EncryptedItem = v.InferOutput<typeof encryptedItemSchema>;
export const mutationSchema = v.pipe(
  checkedObject({
    id: idSchema,
    baseVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
    item: encryptedItemSchema,
  }),
  v.check((m) => m.id === m.item.revisionId),
);
export type Mutation = v.InferOutput<typeof mutationSchema>;
export const eventSchema = v.pipe(
  checkedObject({
    cursor: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    mutationId: idSchema,
    version: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    item: encryptedItemSchema,
  }),
  v.check((e) => e.mutationId === e.item.revisionId),
);
export type SyncEvent = v.InferOutput<typeof eventSchema>;
export const navigationEventSchema = checkedObject({
  cursor: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  version: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  page: checkedObject({
    ...v.pick(encryptedItemSchema.pipe[1], ["id", "vaultId", "keyVersion", "deleted"]).entries,
    navigation: pageMetadataSchema,
  }),
});
export type NavigationEvent = v.InferOutput<typeof navigationEventSchema>;
const streamEventSchema = v.union([navigationEventSchema, eventSchema]);
export const streamPageSchema = checkedObject({
  events: v.pipe(v.array(streamEventSchema), v.maxLength(100)),
  cursor: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  more: v.boolean(),
});
export type StreamPage = v.InferOutput<typeof streamPageSchema>;
export const streamRequestSchema = checkedObject({
  type: v.literal("read"),
  id: idSchema,
  cursor: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  pageId: v.optional(v.nullable(idSchema)),
  selection: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
});
export type StreamRequest = v.InferOutput<typeof streamRequestSchema>;
export function navigationEvent(event: SyncEvent): NavigationEvent | SyncEvent {
  const { id, vaultId, keyVersion, deleted, navigation } = event.item;
  // Even unselected clients must authenticate and replace the cached body on retirement.
  if (!navigation || navigation.purged) return event;
  return {
    cursor: event.cursor,
    version: event.version,
    page: { id, vaultId, keyVersion, deleted, navigation },
  };
}
export const attachmentSchema = checkedObject({
  id: idSchema,
  vaultId: idSchema,
  keyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  wrappedKey: envelopeSchema,
  content: envelopeSchema,
});
export type Attachment = v.InferOutput<typeof attachmentSchema>;
export const workspaceAccessSchema = checkedObject({
  vaultId: idSchema,
  keyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  membershipId: v.optional(idSchema),
  wrappedKey: envelopeSchema,
});
export type WorkspaceAccess = v.InferOutput<typeof workspaceAccessSchema>;
const workspaceMemberProfileSchema = checkedObject({
  keyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  revision: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  ciphertext: workspaceProfileEnvelopeSchema,
  avatarId: v.optional(v.nullable(idSchema)),
  updatedAt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});
export type WorkspaceMemberProfile = v.InferOutput<typeof workspaceMemberProfileSchema>;
export const workspaceMemberSchema = checkedObject({
  id: v.optional(idSchema),
  userId: idSchema,
  role: workspaceRoleSchema,
  profile: v.optional(v.nullable(workspaceMemberProfileSchema)),
});
export type WorkspaceMember = v.InferOutput<typeof workspaceMemberSchema>;
export const pendingWorkspaceInvitationSchema = checkedObject({
  id: idSchema,
  role: workspaceRoleSchema,
  expiresAt: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
});

const workspaceFields = checkedObject({
  id: idSchema,
  ownerId: idSchema,
  keyVersion: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
  history: v.optional(keyHistorySegmentSchema),
  revoked: v.optional(v.boolean()),
  membershipId: v.optional(idSchema),
  joinedKeyVersion: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
  rotationPending: v.optional(v.boolean()),
  keyPending: v.optional(v.boolean()),
  grantRequired: v.optional(v.boolean()),
  grantDeviceId: v.optional(idSchema),
  metadata: v.nullable(envelopeSchema),
  ownerProfile: v.optional(v.nullable(workspaceMemberProfileSchema)),
  access: v.optional(workspaceAccessSchema),
  role: v.optional(workspaceRoleSchema),
});
function validWorkspaceHistory({
  id,
  keyVersion = 1,
  history,
}: v.InferOutput<typeof workspaceFields>) {
  return history
    ? history.kind === "workspace" &&
        history.vaultId === id &&
        history.head.keyVersion === keyVersion
    : keyVersion <= MAX_LEGACY_KEYS;
}
export const workspaceSchema = v.pipe(...workspaceFields.pipe, v.check(validWorkspaceHistory));
export type Workspace = v.InferOutput<typeof workspaceSchema>;
export function withoutWorkspaceMembership({
  membershipId: _id,
  joinedKeyVersion: _joined,
  rotationPending: _pending,
  keyPending: _keyPending,
  grantRequired: _grant,
  grantDeviceId: _grantDevice,
  ownerProfile: _ownerProfile,
  ...workspace
}: Workspace) {
  return workspace;
}
const workspaceInvitationPreviewFields = checkedObject({
  ...workspaceSchema.pipe[1].entries,
  keyVersion: v.nonOptional(workspaceSchema.pipe[1].entries.keyVersion),
  encryptedKey: envelopeSchema,
});
export const workspaceInvitationPreviewSchema = v.pipe(
  ...workspaceInvitationPreviewFields.pipe,
  v.check((preview) => validWorkspaceHistory(preview)),
);
export const syncStatusSchema = checkedObject({
  type: v.literal("status"),
  selective: v.optional(v.boolean()),
  cursor: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  keys: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u)),
  workspaces: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u)),
  workspaceList: v.optional(v.array(workspaceSchema)),
  page: v.optional(
    checkedObject({
      id: idSchema,
      version: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
    }),
  ),
});
export type SyncStatus = v.InferOutput<typeof syncStatusSchema>;
const savedSchema = checkedObject({
  type: v.literal("saved"),
  mutationId: idSchema,
  cursor: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  version: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  previous: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
});
export type Saved = v.InferOutput<typeof savedSchema>;
export const pageSocketMessageSchema = checkedVariant("type", [
  syncStatusSchema.pipe[1],
  savedSchema.pipe[1],
  v.object({ type: v.literal("event"), event: eventSchema }),
  v.object({
    type: v.literal("update"),
    event: streamEventSchema,
    previous: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
  }),
  v.object({ type: v.literal("history"), id: idSchema, history: streamPageSchema }),
  v.object({
    type: v.literal("sync"),
    pageId: idSchema,
    cursor: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  }),
  v.pipe(
    v.object({
      type: v.literal("ack"),
      mutationId: idSchema,
      event: eventSchema,
      previous: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
    }),
    v.check((ack) => ack.mutationId === ack.event.mutationId),
  ),
  v.object({
    type: v.literal("error"),
    mutationId: v.optional(idSchema),
    readId: v.optional(idSchema),
    status: v.pipe(v.number(), v.safeInteger()),
    data: v.unknown(),
  }),
]);
export const pullSchema = checkedObject({
  events: v.array(eventSchema),
  cursor: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  more: v.boolean(),
});
export type StreamUpdate = Extract<
  v.InferOutput<typeof pageSocketMessageSchema>,
  { type: "update" }
>;
export async function syncFingerprint(value: unknown) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(value)),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
export function workspaceFingerprint(workspaces: Workspace[]) {
  return syncFingerprint(
    workspaces
      .filter((entry) => !entry.revoked)
      .map(({ ownerProfile: _ownerProfile, ...entry }) => v.parse(workspaceSchema, entry))
      .toSorted((a, b) => a.id.localeCompare(b.id)),
  );
}
export const workspaceNameSchema = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1, "名前を入力してください"),
  v.maxLength(100, "名前は100文字以内にしてください"),
);
export const backupSchema = v.pipe(
  checkedObject({
    format: v.literal("veylo-backup"),
    version: v.picklist([1, 2]),
    bundle: keyBundleSchema,
    items: v.pipe(v.array(encryptedItemSchema), v.maxLength(10000)),
    attachments: v.array(attachmentSchema),
    workspaces: v.optional(v.pipe(v.array(workspaceSchema), v.maxLength(1000))),
    pendingPages: pendingBackupPagesSchema(encryptedItemSchema),
    confirmedVersions: confirmedBackupVersionsSchema,
    history: v.optional(v.pipe(v.array(keyHistorySegmentSchema), v.maxLength(262_144))),
    manifest: envelopeSchema,
  }),
  v.check(({ version, bundle, history }) =>
    version === 1 ? !history && !bundle.vaults.some((vault) => vault.history) : Boolean(history),
  ),
  v.check(
    ({ version, workspaces }) =>
      version === 2 || !workspaces?.some((workspace) => workspace.history),
  ),
);
export type Backup = v.InferOutput<typeof backupSchema>;
export const conflictSchema = checkedObject({
  item: encryptedItemSchema,
  version: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
});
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
export const keyResponseSchema = checkedObject({
  bundle: keyBundleSchema,
  version: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
});
export type KeyResponse = v.InferOutput<typeof keyResponseSchema>;
export const keyVersionSchema = checkedObject({
  version: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
});
export type KeyVersion = v.InferOutput<typeof keyVersionSchema>;
export * from "./account-passkeys";
export * from "./account-sessions";
export function requireValue<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("必要なデータがありません");
  return value;
}
export { equalRecords, isRecord, stringRecordSchema as recordSchema } from "./validation";
