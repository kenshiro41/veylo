import { type SQL, and, eq, getTableColumns, sql } from "drizzle-orm";
import { type DrizzleD1Database } from "drizzle-orm/d1";
import { vaultAccessCondition } from "./authorization";
import { attachments, vaults } from "./schema";

export function readableAttachment(
  db: DrizzleD1Database,
  userId: string,
  id: string,
  authorized: SQL,
) {
  return db
    .select({ objectKey: attachments.objectKey })
    .from(attachments)
    .innerJoin(vaults, eq(vaults.id, attachments.vaultId))
    .where(
      and(
        eq(attachments.id, id),
        eq(vaults.deleted, false),
        vaultAccessCondition(sql`${vaults.userId}`, sql`${vaults.id}`, userId),
        authorized,
      ),
    )
    .get();
}
export async function attachmentForUpload(db: DrizzleD1Database, id: string, authorized: SQL) {
  const row = await db
    .select({
      approved: sql<number>`${authorized}`,
      registration: getTableColumns(attachments),
    })
    .from(sql`(select 1)`)
    .leftJoin(attachments, eq(attachments.id, id))
    .get();
  if (!row?.approved) throw new Error("SESSION_EXPIRED");
  return row.registration;
}
