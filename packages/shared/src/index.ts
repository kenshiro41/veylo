import { z } from "zod";
import { b64, credentialIdSchema, type Envelope, envelopeSchema, idSchema } from "./primitives";
import {
  devicePublicKeySchema,
  deviceStatusSchema,
  fingerprintSchema,
  passkeyDeviceTypeSchema,
} from "./device-auth";
import { authenticationOptionsSchema, registrationOptionsSchema } from "./passkey-options";
export { b64, credentialIdSchema, type Envelope, envelopeSchema, idSchema } from "./primitives";
export * from "./device-auth";
export const kdfSchema = z.object({
  algorithm: z.literal("argon2id"),
  salt: b64,
  memory: z.literal(65536),
  iterations: z.literal(3),
  parallelism: z.literal(1),
});
const wrappedVaultSchema = z.object({
  keyVersion: z.number().int().positive(),
  master: envelopeSchema,
  recovery: envelopeSchema,
});
export const vaultKeySchema = wrappedVaultSchema.extend({
  id: idSchema, // Retain retired vault keys so existing encrypted backups remain recoverable.
  kind: z.enum(["notes", "passwords"]),
  previous: z.array(wrappedVaultSchema).max(100).default([]),
});
const keyEnvelopeSchema = envelopeSchema.extend({ data: b64.length(64) });
const passkeyAccessSchema = z.object({
  v: z.literal(1),
  keyVersion: z.number().int().positive().optional(),
  recovery: keyEnvelopeSchema,
  credentials: z
    .array(z.object({ id: credentialIdSchema, key: keyEnvelopeSchema }))
    .min(0)
    .max(16)
    .refine((entries) => new Set(entries.map(({ id }) => id)).size === entries.length),
});
export const keyBundleSchema = z
  .object({
    v: z.literal(1),
    id: idSchema,
    kdf: kdfSchema.nullable(),
    vaults: z.array(vaultKeySchema).min(1).max(2),
    passkeyAccess: passkeyAccessSchema.optional(),
  })
  .refine(
    (b) =>
      (b.kdf === null) === Boolean(b.passkeyAccess) &&
      b.vaults.some((v) => v.kind === "notes") &&
      new Set(b.vaults.map((v) => v.kind)).size === b.vaults.length &&
      new Set(b.vaults.map((v) => v.id)).size === b.vaults.length,
  );
export type KeyBundle = z.infer<typeof keyBundleSchema>;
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
export const pageMetadataSchema = envelopeSchema.extend({ data: b64.max(8192) });
export const encryptedItemSchema = z.object({
  id: idSchema,
  vaultId: idSchema,
  revisionId: idSchema,
  cryptoVersion: z.literal(1),
  keyVersion: z.number().int().positive(),
  updatedAt: z.number().int().nonnegative(),
  deleted: z.boolean(),
  navigation: pageMetadataSchema.optional(),
  wrappedKey: envelopeSchema,
  content: envelopeSchema.extend({
    data: b64.max(1_000_000, "ページが大きすぎます。複数のページに分けてください。"),
  }),
});
export type EncryptedItem = z.infer<typeof encryptedItemSchema>;
export const mutationSchema = z
  .object({ id: idSchema, baseVersion: z.number().int().nonnegative(), item: encryptedItemSchema })
  .refine((m) => m.id === m.item.revisionId);
export type Mutation = z.infer<typeof mutationSchema>;
export const eventSchema = z
  .object({
    cursor: z.number().int().positive(),
    mutationId: idSchema,
    version: z.number().int().positive(),
    item: encryptedItemSchema,
  })
  .refine((e) => e.mutationId === e.item.revisionId);
export type SyncEvent = z.infer<typeof eventSchema>;
export const navigationEventSchema = z.object({
  cursor: z.number().int().positive(),
  version: z.number().int().positive(),
  page: encryptedItemSchema
    .pick({ id: true, vaultId: true, keyVersion: true, deleted: true })
    .extend({ navigation: pageMetadataSchema }),
});
export type NavigationEvent = z.infer<typeof navigationEventSchema>;
export const streamEventSchema = z.union([navigationEventSchema, eventSchema]);
export const streamPageSchema = z.object({
  events: z.array(streamEventSchema).max(100),
  cursor: z.number().int().nonnegative(),
  more: z.boolean(),
});
export type StreamPage = z.infer<typeof streamPageSchema>;
export const streamRequestSchema = z.object({
  type: z.literal("read"),
  id: idSchema,
  cursor: z.number().int().nonnegative(),
  pageId: idSchema.nullable().optional(),
  selection: z.number().int().positive().optional(),
});
export type StreamRequest = z.infer<typeof streamRequestSchema>;
export function navigationEvent(event: SyncEvent): NavigationEvent | SyncEvent {
  const { id, vaultId, keyVersion, deleted, navigation } = event.item;
  if (!navigation) return event;
  return {
    cursor: event.cursor,
    version: event.version,
    page: { id, vaultId, keyVersion, deleted, navigation },
  };
}
export const attachmentSchema = z.object({
  id: idSchema,
  vaultId: idSchema,
  keyVersion: z.number().int().positive(),
  wrappedKey: envelopeSchema,
  content: envelopeSchema,
});
export type Attachment = z.infer<typeof attachmentSchema>;
export const workspaceAccessSchema = z.object({
  vaultId: idSchema,
  keyVersion: z.number().int().positive(),
  wrappedKey: envelopeSchema,
});
export type WorkspaceAccess = z.infer<typeof workspaceAccessSchema>;
export const workspaceRoleSchema = z.enum(["viewer", "editor"]);
export type WorkspaceRole = z.infer<typeof workspaceRoleSchema>;
export const workspaceMemberSchema = z.object({
  id: idSchema,
  userId: idSchema,
  role: workspaceRoleSchema,
});
export type WorkspaceMember = z.infer<typeof workspaceMemberSchema>;
export const workspaceSchema = z.object({
  id: idSchema,
  ownerId: idSchema,
  keyVersion: z.number().int().min(1).max(101).optional(),
  revoked: z.boolean().optional(),
  metadata: envelopeSchema.nullable(),
  access: workspaceAccessSchema.optional(),
  role: workspaceRoleSchema.optional(),
});
export type Workspace = z.infer<typeof workspaceSchema>;
export const workspaceInvitationPreviewSchema = workspaceSchema.extend({
  encryptedKey: envelopeSchema,
});
export type WorkspaceInvitationPreview = z.infer<typeof workspaceInvitationPreviewSchema>;
export const syncStatusSchema = z.object({
  type: z.literal("status"),
  selective: z.boolean().optional(),
  cursor: z.number().int().nonnegative(),
  keys: z.string().regex(/^[0-9a-f]{64}$/u),
  workspaces: z.string().regex(/^[0-9a-f]{64}$/u),
  workspaceList: workspaceSchema.array().optional(),
  page: z.object({ id: idSchema, version: z.number().int().nonnegative() }).optional(),
});
export type SyncStatus = z.infer<typeof syncStatusSchema>;
const savedSchema = z.object({
  type: z.literal("saved"),
  mutationId: idSchema,
  cursor: z.number().int().positive(),
  version: z.number().int().positive(),
  previous: z.number().int().nonnegative().optional(),
});
export type Saved = z.infer<typeof savedSchema>;
export const pageSocketMessageSchema = z.discriminatedUnion("type", [
  syncStatusSchema,
  savedSchema,
  z.object({ type: z.literal("event"), event: eventSchema }),
  z.object({
    type: z.literal("update"),
    event: streamEventSchema,
    previous: z.number().int().nonnegative().optional(),
  }),
  z.object({ type: z.literal("history"), id: idSchema, history: streamPageSchema }),
  z.object({ type: z.literal("sync"), pageId: idSchema, cursor: z.number().int().positive() }),
  z
    .object({
      type: z.literal("ack"),
      mutationId: idSchema,
      event: eventSchema,
      previous: z.number().int().nonnegative().optional(),
    })
    .refine((ack) => ack.mutationId === ack.event.mutationId),
  z.object({
    type: z.literal("error"),
    mutationId: idSchema.optional(),
    readId: idSchema.optional(),
    status: z.number().int(),
    data: z.unknown(),
  }),
]);
export const pullSchema = z.object({
  events: z.array(eventSchema),
  cursor: z.number().int().nonnegative(),
  more: z.boolean(),
});
export type PullPage = z.infer<typeof pullSchema>;
export type StreamUpdate = Extract<z.infer<typeof pageSocketMessageSchema>, { type: "update" }>;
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
export const workspaceNameSchema = z
  .string()
  .trim()
  .min(1, "名前を入力してください")
  .max(100, "名前は100文字以内にしてください");
export const backupSchema = z.object({
  format: z.literal("veylo-backup"),
  version: z.literal(1),
  bundle: keyBundleSchema,
  items: z.array(encryptedItemSchema).max(10000),
  attachments: z.array(attachmentSchema),
  workspaces: z.array(workspaceSchema).max(1000).optional(),
  manifest: envelopeSchema,
});
export type Backup = z.infer<typeof backupSchema>;
export const conflictSchema = z.object({
  item: encryptedItemSchema,
  version: z.number().int().positive(),
});
export const deviceSchema = z.object({
  id: idSchema,
  name: z.string().max(100),
  status: deviceStatusSchema,
  createdAt: z.number(),
  lastSeenAt: z.number(),
  signPublicKey: devicePublicKeySchema.nullable().optional(),
  encryptPublicKey: devicePublicKeySchema.nullable().optional(),
  keyFingerprint: fingerprintSchema.nullable().optional(),
  approvedAt: z.number().nullable().optional(),
  approvedByDeviceId: idSchema.nullable().optional(),
  sessionCount: z.number().int().nonnegative().optional(),
});
export type Device = z.infer<typeof deviceSchema>;
export const sessionSchema = z.object({
  approved: z.boolean(),
  userId: idSchema,
  deviceId: idSchema,
  deviceName: z.string().max(100).nullable().optional(),
  deviceKeyEnrolled: z.boolean().optional(),
  hasGrant: z.boolean().optional(),
  hasRecoveryKey: z.boolean().optional(),
  keyFingerprint: fingerprintSchema.nullable().optional(),
});
export type Session = z.infer<typeof sessionSchema>;
export const keyResponseSchema = z.object({
  bundle: keyBundleSchema,
  version: z.number().int().positive(),
});
export type KeyResponse = z.infer<typeof keyResponseSchema>;
export const keyVersionSchema = z.object({ version: z.number().int().positive() });
export type KeyVersion = z.infer<typeof keyVersionSchema>;
export const passkeySummarySchema = z.object({
  id: credentialIdSchema,
  unlocks: z.boolean(),
  name: z.string().max(100).optional(),
  deviceType: passkeyDeviceTypeSchema.optional(),
  backedUp: z.boolean().optional(),
  createdAt: z.number().optional(),
  lastUsedAt: z.number().nullable().optional(),
});
export const accountPasskeysSchema = z.array(passkeySummarySchema);
export type PasskeySummary = z.infer<typeof passkeySummarySchema>;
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
export const loginOptionsResponseSchema = authenticationOptionsSchema.extend({
  deviceId: idSchema,
  newDevice: z.boolean().optional(),
  enrollDeviceKey: z.boolean().optional(),
});
export type LoginOptionsResponse = z.infer<typeof loginOptionsResponseSchema>;
export const registerOptionsResponseSchema = registrationOptionsSchema.extend({
  deviceId: idSchema,
});
export type RegisterOptionsResponse = z.infer<typeof registerOptionsResponseSchema>;
export const reauthOptionsResponseSchema = authenticationOptionsSchema.extend({
  deviceId: idSchema,
  enrollDeviceKey: z.boolean().optional(),
});
export type ReauthOptionsResponse = z.infer<typeof reauthOptionsResponseSchema>;
export const sessionListSchema = z.array(z.unknown());
export function requireValue<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("必要なデータがありません");
  return value;
}
export const recordSchema = z.record(z.string(), z.unknown());
