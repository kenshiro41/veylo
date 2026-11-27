import * as v from "valibot";
import {
  devicePublicKeySchema,
  deviceStatusSchema,
  fingerprintSchema,
  passkeyDeviceTypeSchema,
} from "./device-auth";
import { authenticationOptionsSchema, registrationOptionsSchema } from "./passkey-options";
import { b64, credentialIdSchema, type Envelope, envelopeSchema, idSchema } from "./primitives";
import {
  checkedObject,
  checkedLooseObject,
  checkedVariant,
  stringRecordSchema,
} from "./validation";
export { b64, credentialIdSchema, type Envelope, envelopeSchema, idSchema } from "./primitives";
export * from "./device-auth";
export const kdfSchema = checkedObject({
  algorithm: v.literal("argon2id"),
  salt: b64,
  memory: v.literal(65536),
  iterations: v.literal(3),
  parallelism: v.literal(1),
});
const wrappedVaultSchema = checkedObject({
  keyVersion: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(1)),
  master: envelopeSchema,
  recovery: envelopeSchema,
});
export const vaultKeySchema = checkedObject({
  ...wrappedVaultSchema.pipe[1].entries,
  id: idSchema, // Retain retired vault keys so existing encrypted backups remain recoverable.
  kind: v.picklist(["notes", "passwords"]),
  previous: v.optional(v.pipe(v.array(wrappedVaultSchema), v.maxLength(100)), () => []),
});
const keyEnvelopeSchema = checkedObject({
  ...envelopeSchema.pipe[1].entries,
  data: v.pipe(b64, v.length(64)),
});
const passkeyAccessSchema = checkedObject({
  v: v.literal(1),
  keyVersion: v.optional(v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(1))),
  recovery: keyEnvelopeSchema,
  credentials: v.pipe(
    v.array(checkedObject({ id: credentialIdSchema, key: keyEnvelopeSchema })),
    v.minLength(0),
    v.maxLength(16),
    v.check((entries) => new Set(entries.map(({ id }) => id)).size === entries.length),
  ),
});
export const keyBundleSchema = v.pipe(
  checkedObject({
    v: v.literal(1),
    id: idSchema,
    kdf: v.nullable(kdfSchema),
    vaults: v.pipe(v.array(vaultKeySchema), v.minLength(1), v.maxLength(2)),
    passkeyAccess: v.optional(passkeyAccessSchema),
  }),
  v.check(
    (b) =>
      (b.kdf === null) === Boolean(b.passkeyAccess) &&
      b.vaults.some((vault) => vault.kind === "notes") &&
      new Set(b.vaults.map((vault) => vault.kind)).size === b.vaults.length &&
      new Set(b.vaults.map((vault) => vault.id)).size === b.vaults.length,
  ),
);
export type KeyBundle = v.InferOutput<typeof keyBundleSchema>;
function sameRecoveryEnvelope(previous: Envelope, next?: Envelope) {
  return next?.iv === previous.iv && next.data === previous.data;
}
export function preservesPasskeyAccess(previous: KeyBundle, next: KeyBundle) {
  const access = previous.passkeyAccess;
  if (!access) return true;
  const updated = next.passkeyAccess;
  if (!updated) return false;
  const prevVersion = access.keyVersion ?? 1;
  const nextVersion = updated.keyVersion ?? 1;
  if (nextVersion === prevVersion + 1) return true;
  if (nextVersion !== prevVersion) return false;
  if (!sameRecoveryEnvelope(access.recovery, updated.recovery)) return false;
  return access.credentials.every(({ id, key }) =>
    sameRecoveryEnvelope(key, updated.credentials.find((entry) => entry.id === id)?.key),
  );
}
export function preservesRecoveryKeys(previous: KeyBundle, next: KeyBundle) {
  return previous.vaults.every((vault) => {
    const updated = next.vaults.find((entry) => entry.id === vault.id && entry.kind === vault.kind);
    if (!updated || updated.keyVersion < vault.keyVersion) return false;
    const history = new Map(updated.previous.map((key) => [key.keyVersion, key.recovery]));
    const current =
      updated.keyVersion === vault.keyVersion ? updated.recovery : history.get(vault.keyVersion);
    return (
      sameRecoveryEnvelope(vault.recovery, current) &&
      vault.previous.every(({ keyVersion, recovery }) =>
        sameRecoveryEnvelope(recovery, history.get(keyVersion)),
      )
    );
  });
}
export const pageMetadataSchema = checkedObject({
  ...envelopeSchema.pipe[1].entries,
  data: v.pipe(b64, v.maxLength(8192)),
});
export const encryptedItemSchema = checkedObject({
  id: idSchema,
  vaultId: idSchema,
  revisionId: idSchema,
  cryptoVersion: v.literal(1),
  keyVersion: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(1)),
  updatedAt: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(0)),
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
    baseVersion: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(0)),
    item: encryptedItemSchema,
  }),
  v.check((m) => m.id === m.item.revisionId),
);
export type Mutation = v.InferOutput<typeof mutationSchema>;
export const eventSchema = v.pipe(
  checkedObject({
    cursor: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(1)),
    mutationId: idSchema,
    version: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(1)),
    item: encryptedItemSchema,
  }),
  v.check((e) => e.mutationId === e.item.revisionId),
);
export type SyncEvent = v.InferOutput<typeof eventSchema>;
export const navigationEventSchema = checkedObject({
  cursor: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(1)),
  version: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(1)),
  page: checkedObject({
    ...v.pick(encryptedItemSchema.pipe[1], ["id", "vaultId", "keyVersion", "deleted"]).entries,
    navigation: pageMetadataSchema,
  }),
});
export type NavigationEvent = v.InferOutput<typeof navigationEventSchema>;
export const streamEventSchema = v.union([navigationEventSchema, eventSchema]);
export const streamPageSchema = checkedObject({
  events: v.pipe(v.array(streamEventSchema), v.maxLength(100)),
  cursor: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(0)),
  more: v.boolean(),
});
export type StreamPage = v.InferOutput<typeof streamPageSchema>;
export const streamRequestSchema = checkedObject({
  type: v.literal("read"),
  id: idSchema,
  cursor: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(0)),
  pageId: v.optional(v.nullable(idSchema)),
  selection: v.optional(v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(1))),
});
export type StreamRequest = v.InferOutput<typeof streamRequestSchema>;
export function navigationEvent(event: SyncEvent): NavigationEvent | SyncEvent {
  const { id, vaultId, keyVersion, deleted, navigation } = event.item;
  if (!navigation) return event;
  return {
    cursor: event.cursor,
    version: event.version,
    page: { id, vaultId, keyVersion, deleted, navigation },
  };
}
export const attachmentSchema = checkedObject({
  id: idSchema,
  vaultId: idSchema,
  keyVersion: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(1)),
  wrappedKey: envelopeSchema,
  content: envelopeSchema,
});
export type Attachment = v.InferOutput<typeof attachmentSchema>;
export const workspaceAccessSchema = checkedObject({
  vaultId: idSchema,
  keyVersion: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(1)),
  wrappedKey: envelopeSchema,
});
export type WorkspaceAccess = v.InferOutput<typeof workspaceAccessSchema>;
export const workspaceRoleSchema = v.picklist(["viewer", "editor"]);
export type WorkspaceRole = v.InferOutput<typeof workspaceRoleSchema>;
export const workspaceMemberSchema = checkedObject({
  id: idSchema,
  userId: idSchema,
  role: workspaceRoleSchema,
});
export type WorkspaceMember = v.InferOutput<typeof workspaceMemberSchema>;
export const workspaceSchema = checkedObject({
  id: idSchema,
  ownerId: idSchema,
  keyVersion: v.optional(
    v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(1), v.maxValue(101)),
  ),
  revoked: v.optional(v.boolean()),
  metadata: v.nullable(envelopeSchema),
  access: v.optional(workspaceAccessSchema),
  role: v.optional(workspaceRoleSchema),
});
export type Workspace = v.InferOutput<typeof workspaceSchema>;
export const workspaceInvitationPreviewSchema = checkedObject({
  ...workspaceSchema.pipe[1].entries,
  encryptedKey: envelopeSchema,
});
export type WorkspaceInvitationPreview = v.InferOutput<typeof workspaceInvitationPreviewSchema>;
export const syncStatusSchema = checkedObject({
  type: v.literal("status"),
  selective: v.optional(v.boolean()),
  cursor: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(0)),
  keys: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u)),
  workspaces: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u)),
  workspaceList: v.optional(v.array(workspaceSchema)),
  page: v.optional(
    checkedObject({
      id: idSchema,
      version: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(0)),
    }),
  ),
});
export type SyncStatus = v.InferOutput<typeof syncStatusSchema>;
const savedSchema = checkedObject({
  type: v.literal("saved"),
  mutationId: idSchema,
  cursor: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(1)),
  version: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(1)),
  previous: v.optional(v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(0))),
});
export type Saved = v.InferOutput<typeof savedSchema>;
export const pageSocketMessageSchema = checkedVariant("type", [
  syncStatusSchema.pipe[1],
  savedSchema.pipe[1],
  v.object({ type: v.literal("event"), event: eventSchema }),
  v.object({
    type: v.literal("update"),
    event: streamEventSchema,
    previous: v.optional(v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(0))),
  }),
  v.object({ type: v.literal("history"), id: idSchema, history: streamPageSchema }),
  v.object({
    type: v.literal("sync"),
    pageId: idSchema,
    cursor: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(1)),
  }),
  v.pipe(
    v.object({
      type: v.literal("ack"),
      mutationId: idSchema,
      event: eventSchema,
      previous: v.optional(v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(0))),
    }),
    v.check((ack) => ack.mutationId === ack.event.mutationId),
  ),
  v.object({
    type: v.literal("error"),
    mutationId: v.optional(idSchema),
    readId: v.optional(idSchema),
    status: v.pipe(v.number(), v.finite(), v.safeInteger()),
    data: v.unknown(),
  }),
]);
export const pullSchema = checkedObject({
  events: v.array(eventSchema),
  cursor: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(0)),
  more: v.boolean(),
});
export type PullPage = v.InferOutput<typeof pullSchema>;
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
    workspaces.filter((entry) => !entry.revoked).toSorted((a, b) => a.id.localeCompare(b.id)),
  );
}
export const workspaceNameSchema = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1, "名前を入力してください"),
  v.maxLength(100, "名前は100文字以内にしてください"),
);
export const backupSchema = checkedObject({
  format: v.literal("veylo-backup"),
  version: v.literal(1),
  bundle: keyBundleSchema,
  items: v.pipe(v.array(encryptedItemSchema), v.maxLength(10000)),
  attachments: v.array(attachmentSchema),
  workspaces: v.optional(v.pipe(v.array(workspaceSchema), v.maxLength(1000))),
  manifest: envelopeSchema,
});
export type Backup = v.InferOutput<typeof backupSchema>;
export const conflictSchema = checkedObject({
  item: encryptedItemSchema,
  version: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(1)),
});
export const deviceSchema = checkedObject({
  id: idSchema,
  name: v.pipe(v.string(), v.maxLength(100)),
  status: deviceStatusSchema,
  createdAt: v.pipe(v.number(), v.finite()),
  lastSeenAt: v.pipe(v.number(), v.finite()),
  signPublicKey: v.optional(v.nullable(devicePublicKeySchema)),
  encryptPublicKey: v.optional(v.nullable(devicePublicKeySchema)),
  keyFingerprint: v.optional(v.nullable(fingerprintSchema)),
  approvedAt: v.optional(v.nullable(v.pipe(v.number(), v.finite()))),
  approvedByDeviceId: v.optional(v.nullable(idSchema)),
  sessionCount: v.optional(v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(0))),
});
export type Device = v.InferOutput<typeof deviceSchema>;
export const sessionSchema = checkedObject({
  approved: v.boolean(),
  userId: idSchema,
  deviceId: idSchema,
  deviceName: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(100)))),
  deviceKeyEnrolled: v.optional(v.boolean()),
  hasGrant: v.optional(v.boolean()),
  hasRecoveryKey: v.optional(v.boolean()),
  keyFingerprint: v.optional(v.nullable(fingerprintSchema)),
});
export type Session = v.InferOutput<typeof sessionSchema>;
export const keyResponseSchema = checkedObject({
  bundle: keyBundleSchema,
  version: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(1)),
});
export type KeyResponse = v.InferOutput<typeof keyResponseSchema>;
export const keyVersionSchema = checkedObject({
  version: v.pipe(v.number(), v.finite(), v.safeInteger(), v.minValue(1)),
});
export type KeyVersion = v.InferOutput<typeof keyVersionSchema>;
export const passkeySummarySchema = checkedObject({
  id: credentialIdSchema,
  unlocks: v.boolean(),
  name: v.optional(v.pipe(v.string(), v.maxLength(100))),
  deviceType: v.optional(passkeyDeviceTypeSchema),
  backedUp: v.optional(v.boolean()),
  createdAt: v.optional(v.pipe(v.number(), v.finite())),
  lastUsedAt: v.optional(v.nullable(v.pipe(v.number(), v.finite()))),
});
export const accountPasskeysSchema = v.array(passkeySummarySchema);
export type PasskeySummary = v.InferOutput<typeof passkeySummarySchema>;
export type PasskeyResponse = {
  id: string;
  rawId: string;
  type: string;
  response: object;
  clientExtensionResults: Record<string, unknown>;
};
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export { authenticationOptionsSchema, registrationOptionsSchema } from "./passkey-options";
export const loginOptionsResponseSchema = checkedLooseObject({
  ...authenticationOptionsSchema.pipe[1].entries,
  deviceId: idSchema,
  newDevice: v.optional(v.boolean()),
  enrollDeviceKey: v.optional(v.boolean()),
});
export type LoginOptionsResponse = v.InferOutput<typeof loginOptionsResponseSchema>;
export const registerOptionsResponseSchema = checkedLooseObject({
  ...registrationOptionsSchema.pipe[1].entries,
  deviceId: idSchema,
});
export type RegisterOptionsResponse = v.InferOutput<typeof registerOptionsResponseSchema>;
export const reauthOptionsResponseSchema = checkedLooseObject({
  ...authenticationOptionsSchema.pipe[1].entries,
  deviceId: idSchema,
  enrollDeviceKey: v.optional(v.boolean()),
});
export type ReauthOptionsResponse = v.InferOutput<typeof reauthOptionsResponseSchema>;
export const sessionListSchema = v.array(v.unknown());
export function requireValue<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("必要なデータがありません");
  return value;
}
export const recordSchema = stringRecordSchema;
