import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core";
import { users } from "./vault-schema";

export const devices = sqliteTable(
  "devices",
  {
    id: text().primaryKey(),
    userId: text()
      .notNull()
      .references(() => users.id),
    tokenHash: text().notNull().unique(),
    name: text().notNull(),
    status: text({ enum: ["pending", "approved", "revoked", "rejected"] }).notNull(),
    createdAt: integer().notNull(),
    lastSeenAt: integer().notNull(),
    signPublicKey: text(),
    encryptPublicKey: text(),
    keyFingerprint: text(),
    approvedAt: integer(),
    approvedByDeviceId: text(),
  },
  (t) => [index("devices_user").on(t.userId)],
);
export const pushSubscriptions = sqliteTable(
  "push_subscriptions",
  {
    deviceId: text()
      .primaryKey()
      .references(() => devices.id, { onDelete: "cascade" }),
    userId: text()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    endpoint: text().notNull().unique(),
    p256dh: text().notNull(),
    auth: text().notNull(),
    createdAt: integer().notNull(),
    updatedAt: integer().notNull(),
  },
  (t) => [index("push_subscriptions_user").on(t.userId)],
);
