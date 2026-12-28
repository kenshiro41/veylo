import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
// Independent of users so an authenticated receipt survives the final purge.
export const erasures = sqliteTable("erasures", {
  userId: text().primaryKey(),
  requestId: text().notNull().unique(),
  sessionId: text(),
  deviceId: text(),
  managementId: text(),
  snapshot: text(),
  expiresAt: integer().notNull(),
  phase: text({ enum: ["prepared", "authorized", "pending", "complete"] }).notNull(),
  secretHash: text(),
  retryAt: integer().notNull().default(0),
});
export const attachmentAttempts = sqliteTable("attachment_attempts", {
  id: text().primaryKey(),
  userId: text().notNull(),
  objectKey: text().notNull(),
  createdAt: integer().notNull(),
});
