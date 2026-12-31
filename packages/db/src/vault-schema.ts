import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core";
import type { Envelope, KeyBundle } from "@veylo/shared";
export const users = sqliteTable("users", {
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
});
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
  (t) => [index("attachment_retirements_pending").on(t.deletedAt, t.createdAt)],
);
