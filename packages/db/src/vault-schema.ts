import { sql } from "drizzle-orm";
import { sqliteTable, text, integer, index, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { Envelope, KeyBundle } from "@veylo/shared";
export const users = sqliteTable(
  "users",
  {
    id: text().primaryKey(),
    bundle: text({ mode: "json" }).$type<KeyBundle>().notNull(),
    bundleVersion: integer().notNull().default(1),
    createdAt: integer().notNull(),
    recoveryPublicKey: text(),
    accessKeyVersion: integer().notNull().default(1),
    encryptedDisplayName: text({ mode: "json" }).$type<Envelope>(),
    minDeviceSuite: integer().notNull().default(1),
    encryptedAvatar: text({ mode: "json" }).$type<Envelope>(),
    avatarId: text(),
  },
  (t) => [
    index("users_avatar")
      .on(t.avatarId)
      .where(sql`avatar_id is not null`),
  ],
);
export const vaults = sqliteTable(
  "vaults",
  {
    id: text().primaryKey(),
    userId: text()
      .notNull()
      .references(() => users.id),
    kind: text().notNull(),
    cryptoVersion: integer().notNull().default(1),
    keyVersion: integer().notNull(),
    updatedAt: integer().notNull(),
    deleted: integer({ mode: "boolean" }).notNull().default(false),
  },
  (t) => [index("vaults_user_kind").on(t.userId, t.kind)],
);
export const vaultKeys = sqliteTable(
  "vault_keys",
  {
    id: text().primaryKey(),
    vaultId: text()
      .notNull()
      .references(() => vaults.id),
    keyVersion: integer().notNull(),
    master: text({ mode: "json" }).$type<Envelope>().notNull(),
    recovery: text({ mode: "json" }).$type<Envelope>().notNull(),
    cryptoVersion: integer().notNull().default(1),
    updatedAt: integer().notNull(),
  },
  (t) => [uniqueIndex("vault_keys_version").on(t.vaultId, t.keyVersion)],
);
export const shares = sqliteTable(
  "shares",
  {
    id: text().primaryKey(),
    userId: text()
      .notNull()
      .references(() => users.id),
    vaultId: text()
      .notNull()
      .references(() => vaults.id),
    pageId: text().notNull(),
    envelope: text({ mode: "json" }).$type<Envelope>(),
    createdAt: integer().notNull(),
    expiresAt: integer(),
  },
  (t) => [
    index("shares_owner_page").on(t.userId, t.vaultId, t.pageId),
    index("shares_expiry").on(t.expiresAt),
  ],
);
export const attachments = sqliteTable(
  "attachments",
  {
    id: text().primaryKey(),
    userId: text().notNull(),
    vaultId: text()
      .notNull()
      .references(() => vaults.id),
    objectKey: text().notNull(),
    createdAt: integer().notNull(),
  },
  (t) => [
    index("attachments_user_object").on(t.userId, t.objectKey),
    index("attachments_object").on(t.objectKey),
  ],
);
export const attachmentRetirements = sqliteTable(
  "attachment_retirements",
  {
    id: text().primaryKey(),
    userId: text().notNull(),
    vaultId: text()
      .notNull()
      .references(() => vaults.id),
    objectKey: text().notNull(),
    createdAt: integer().notNull(),
    deletedAt: integer(),
  },
  (t) => [
    index("attachment_retirements_user_deleted").on(t.userId, t.deletedAt),
    index("attachment_retirements_pending").on(t.deletedAt, t.createdAt),
  ],
);
