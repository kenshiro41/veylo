import { sql } from "drizzle-orm";
import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core";
// Independent of users so an authenticated receipt survives the final purge.
export const erasures = sqliteTable(
  "erasures",
  {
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
  },
  (t) => [
    index("erasures_pending_retry")
      .on(t.retryAt)
      .where(sql`phase = 'pending'`),
  ],
);
export const attachmentAttempts = sqliteTable(
  "attachment_attempts",
  {
    id: text().primaryKey(),
    userId: text().notNull(),
    objectKey: text().notNull(),
    createdAt: integer().notNull(),
  },
  (t) => [
    index("attachment_attempts_user_created").on(t.userId, t.createdAt),
    index("attachment_attempts_object").on(t.objectKey),
  ],
);
