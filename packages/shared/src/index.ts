import { checkedObject, checkedLooseObject, checkedVariant, stringRecordSchema } from "./validation";
import * as vb from "valibot";
import {
  devicePublicKeySchema,
  deviceStatusSchema,
  fingerprintSchema,
  passkeyDeviceTypeSchema,
} from "./device-auth";
import { authenticationOptionsSchema, registrationOptionsSchema } from "./passkey-options";
import { b64, credentialIdSchema, type Envelope, envelopeSchema, idSchema } from "./primitives";
export { b64, credentialIdSchema, type Envelope, envelopeSchema, idSchema } from "./primitives";
export * from "./device-auth";
export const kdfSchema = checkedObject({
  algorithm: vb.literal("argon2id"),
  salt: b64,
  memory: vb.literal(65536),
  iterations: vb.literal(3),
  parallelism: vb.literal(1),
});
const wrappedVaultSchema = checkedObject({
  keyVersion: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1)),
  master: envelopeSchema,
  recovery: envelopeSchema,
});
export const vaultKeySchema = checkedObject({ ...wrappedVaultSchema.pipe[1].entries, id: idSchema, // Retain retired vault keys so existing encrypted backups remain recoverable.
  kind: vb.picklist(["notes", "passwords"]),
  previous: vb.optional(vb.pipe(vb.array(wrappedVaultSchema), vb.maxLength(100)), () => []), });
const keyEnvelopeSchema = checkedObject({ ...envelopeSchema.pipe[1].entries, data: vb.pipe(b64, vb.length(64)) });
const passkeyAccessSchema = checkedObject({
  v: vb.literal(1),
  keyVersion: vb.optional(vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1))),
  recovery: keyEnvelopeSchema,
  credentials: vb.pipe(vb.array(checkedObject({ id: credentialIdSchema, key: keyEnvelopeSchema })), vb.minLength(0), vb.maxLength(16), vb.check((entries) => new Set(entries.map(({ id }) => id)).size === entries.length)),
});
export const keyBundleSchema = vb.pipe(checkedObject({
    v: vb.literal(1),
    id: idSchema,
    kdf: vb.nullable(kdfSchema),
    vaults: vb.pipe(vb.array(vaultKeySchema), vb.minLength(1), vb.maxLength(2)),
    passkeyAccess: vb.optional(passkeyAccessSchema),
  }), vb.check(
    (b) =>
      (b.kdf === null) === Boolean(b.passkeyAccess) &&
      b.vaults.some((v) => v.kind === "notes") &&
      new Set(b.vaults.map((v) => v.kind)).size === b.vaults.length &&
      new Set(b.vaults.map((v) => v.id)).size === b.vaults.length,
  ));
export type KeyBundle = vb.InferOutput<typeof keyBundleSchema>;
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
export const pageMetadataSchema = checkedObject({ ...envelopeSchema.pipe[1].entries, data: vb.pipe(b64, vb.maxLength(8192)) });
export const encryptedItemSchema = checkedObject({
  id: idSchema,
  vaultId: idSchema,
  revisionId: idSchema,
  cryptoVersion: vb.literal(1),
  keyVersion: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1)),
  updatedAt: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(0)),
  deleted: vb.boolean(),
  navigation: vb.optional(pageMetadataSchema),
  wrappedKey: envelopeSchema,
  content: checkedObject({ ...envelopeSchema.pipe[1].entries, data: vb.pipe(b64, vb.maxLength(1_000_000, "ページが大きすぎます。複数のページに分けてください。")), }),
});
export type EncryptedItem = vb.InferOutput<typeof encryptedItemSchema>;
export const mutationSchema = vb.pipe(checkedObject({ id: idSchema, baseVersion: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(0)), item: encryptedItemSchema }), vb.check((m) => m.id === m.item.revisionId));
export type Mutation = vb.InferOutput<typeof mutationSchema>;
export const eventSchema = vb.pipe(checkedObject({
    cursor: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1)),
    mutationId: idSchema,
    version: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1)),
    item: encryptedItemSchema,
  }), vb.check((e) => e.mutationId === e.item.revisionId));
export type SyncEvent = vb.InferOutput<typeof eventSchema>;
export const navigationEventSchema = checkedObject({
  cursor: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1)),
  version: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1)),
  page: checkedObject({ ...vb.pick(encryptedItemSchema.pipe[1], ["id", "vaultId", "keyVersion", "deleted"]).entries, navigation: pageMetadataSchema }),
});
export type NavigationEvent = vb.InferOutput<typeof navigationEventSchema>;
export const streamEventSchema = vb.union([navigationEventSchema, eventSchema]);
export const streamPageSchema = checkedObject({
  events: vb.pipe(vb.array(streamEventSchema), vb.maxLength(100)),
  cursor: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(0)),
  more: vb.boolean(),
});
export type StreamPage = vb.InferOutput<typeof streamPageSchema>;
export const streamRequestSchema = checkedObject({
  type: vb.literal("read"),
  id: idSchema,
  cursor: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(0)),
  pageId: vb.optional(vb.nullable(idSchema)),
  selection: vb.optional(vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1))),
});
export type StreamRequest = vb.InferOutput<typeof streamRequestSchema>;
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
  keyVersion: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1)),
  wrappedKey: envelopeSchema,
  content: envelopeSchema,
});
export type Attachment = vb.InferOutput<typeof attachmentSchema>;
export const workspaceAccessSchema = checkedObject({
  vaultId: idSchema,
  keyVersion: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1)),
  wrappedKey: envelopeSchema,
});
export type WorkspaceAccess = vb.InferOutput<typeof workspaceAccessSchema>;
export const workspaceRoleSchema = vb.picklist(["viewer", "editor"]);
export type WorkspaceRole = vb.InferOutput<typeof workspaceRoleSchema>;
export const workspaceMemberSchema = checkedObject({
  id: idSchema,
  userId: idSchema,
  role: workspaceRoleSchema,
});
export type WorkspaceMember = vb.InferOutput<typeof workspaceMemberSchema>;
export const workspaceSchema = checkedObject({
  id: idSchema,
  ownerId: idSchema,
  keyVersion: vb.optional(vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1), vb.maxValue(101))),
  revoked: vb.optional(vb.boolean()),
  metadata: vb.nullable(envelopeSchema),
  access: vb.optional(workspaceAccessSchema),
  role: vb.optional(workspaceRoleSchema),
});
export type Workspace = vb.InferOutput<typeof workspaceSchema>;
export const workspaceInvitationPreviewSchema = checkedObject({ ...workspaceSchema.pipe[1].entries, encryptedKey: envelopeSchema, });
export type WorkspaceInvitationPreview = vb.InferOutput<typeof workspaceInvitationPreviewSchema>;
export const syncStatusSchema = checkedObject({
  type: vb.literal("status"),
  selective: vb.optional(vb.boolean()),
  cursor: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(0)),
  keys: vb.pipe(vb.string(), vb.regex(/^[0-9a-f]{64}$/u)),
  workspaces: vb.pipe(vb.string(), vb.regex(/^[0-9a-f]{64}$/u)),
  workspaceList: vb.optional(vb.array(workspaceSchema)),
  page: vb.optional(checkedObject({ id: idSchema, version: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(0)) })),
});
export type SyncStatus = vb.InferOutput<typeof syncStatusSchema>;
const savedSchema = checkedObject({
  type: vb.literal("saved"),
  mutationId: idSchema,
  cursor: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1)),
  version: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1)),
  previous: vb.optional(vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(0))),
});
export type Saved = vb.InferOutput<typeof savedSchema>;
export const pageSocketMessageSchema = checkedVariant("type", [
  syncStatusSchema.pipe[1],
  savedSchema.pipe[1],
  vb.object({ type: vb.literal("event"), event: eventSchema }),
  vb.object({
    type: vb.literal("update"),
    event: streamEventSchema,
    previous: vb.optional(vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(0))),
  }),
  vb.object({ type: vb.literal("history"), id: idSchema, history: streamPageSchema }),
  vb.object({ type: vb.literal("sync"), pageId: idSchema, cursor: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1)) }),
  vb.pipe(vb.object({
      type: vb.literal("ack"),
      mutationId: idSchema,
      event: eventSchema,
      previous: vb.optional(vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(0))),
    }), vb.check((ack) => ack.mutationId === ack.event.mutationId)),
  vb.object({
    type: vb.literal("error"),
    mutationId: vb.optional(idSchema),
    readId: vb.optional(idSchema),
    status: vb.pipe(vb.number(), vb.finite(), vb.safeInteger()),
    data: vb.unknown(),
  }),
]);
export const pullSchema = checkedObject({
  events: vb.array(eventSchema),
  cursor: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(0)),
  more: vb.boolean(),
});
export type PullPage = vb.InferOutput<typeof pullSchema>;
export type StreamUpdate = Extract<vb.InferOutput<typeof pageSocketMessageSchema>, { type: "update" }>;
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
export const workspaceNameSchema = vb.pipe(vb.string(), vb.trim(), vb.minLength(1, "名前を入力してください"), vb.maxLength(100, "名前は100文字以内にしてください"));
export const backupSchema = checkedObject({
  format: vb.literal("veylo-backup"),
  version: vb.literal(1),
  bundle: keyBundleSchema,
  items: vb.pipe(vb.array(encryptedItemSchema), vb.maxLength(10000)),
  attachments: vb.array(attachmentSchema),
  workspaces: vb.optional(vb.pipe(vb.array(workspaceSchema), vb.maxLength(1000))),
  manifest: envelopeSchema,
});
export type Backup = vb.InferOutput<typeof backupSchema>;
export const conflictSchema = checkedObject({
  item: encryptedItemSchema,
  version: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1)),
});
export const deviceSchema = checkedObject({
  id: idSchema,
  name: vb.pipe(vb.string(), vb.maxLength(100)),
  status: deviceStatusSchema,
  createdAt: vb.pipe(vb.number(), vb.finite()),
  lastSeenAt: vb.pipe(vb.number(), vb.finite()),
  signPublicKey: vb.optional(vb.nullable(devicePublicKeySchema)),
  encryptPublicKey: vb.optional(vb.nullable(devicePublicKeySchema)),
  keyFingerprint: vb.optional(vb.nullable(fingerprintSchema)),
  approvedAt: vb.optional(vb.nullable(vb.pipe(vb.number(), vb.finite()))),
  approvedByDeviceId: vb.optional(vb.nullable(idSchema)),
  sessionCount: vb.optional(vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(0))),
});
export type Device = vb.InferOutput<typeof deviceSchema>;
export const sessionSchema = checkedObject({
  approved: vb.boolean(),
  userId: idSchema,
  deviceId: idSchema,
  deviceName: vb.optional(vb.nullable(vb.pipe(vb.string(), vb.maxLength(100)))),
  deviceKeyEnrolled: vb.optional(vb.boolean()),
  hasGrant: vb.optional(vb.boolean()),
  hasRecoveryKey: vb.optional(vb.boolean()),
  keyFingerprint: vb.optional(vb.nullable(fingerprintSchema)),
});
export type Session = vb.InferOutput<typeof sessionSchema>;
export const keyResponseSchema = checkedObject({
  bundle: keyBundleSchema,
  version: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1)),
});
export type KeyResponse = vb.InferOutput<typeof keyResponseSchema>;
export const keyVersionSchema = checkedObject({ version: vb.pipe(vb.number(), vb.finite(), vb.safeInteger(), vb.minValue(1)) });
export type KeyVersion = vb.InferOutput<typeof keyVersionSchema>;
export const passkeySummarySchema = checkedObject({
  id: credentialIdSchema,
  unlocks: vb.boolean(),
  name: vb.optional(vb.pipe(vb.string(), vb.maxLength(100))),
  deviceType: vb.optional(passkeyDeviceTypeSchema),
  backedUp: vb.optional(vb.boolean()),
  createdAt: vb.optional(vb.pipe(vb.number(), vb.finite())),
  lastUsedAt: vb.optional(vb.nullable(vb.pipe(vb.number(), vb.finite()))),
});
export const accountPasskeysSchema = vb.array(passkeySummarySchema);
export type PasskeySummary = vb.InferOutput<typeof passkeySummarySchema>;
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
export const loginOptionsResponseSchema = checkedLooseObject({ ...authenticationOptionsSchema.pipe[1].entries, deviceId: idSchema,
  newDevice: vb.optional(vb.boolean()),
  enrollDeviceKey: vb.optional(vb.boolean()), });
export type LoginOptionsResponse = vb.InferOutput<typeof loginOptionsResponseSchema>;
export const registerOptionsResponseSchema = checkedLooseObject({ ...registrationOptionsSchema.pipe[1].entries, deviceId: idSchema, });
export type RegisterOptionsResponse = vb.InferOutput<typeof registerOptionsResponseSchema>;
export const reauthOptionsResponseSchema = checkedLooseObject({ ...authenticationOptionsSchema.pipe[1].entries, deviceId: idSchema,
  enrollDeviceKey: vb.optional(vb.boolean()), });
export type ReauthOptionsResponse = vb.InferOutput<typeof reauthOptionsResponseSchema>;
export const sessionListSchema = vb.array(vb.unknown());
export function requireValue<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("必要なデータがありません");
  return value;
}
export const recordSchema = stringRecordSchema;
