import type { D1Database } from "@cloudflare/workers-types";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { Attachment } from "@veylo/shared";
import { sessionCondition } from "./authorization";
import { attachmentAttempts, attachments, vaults } from "./schema";
import { chargeWrite, handleBudgetError, writeCost } from "./write-budget";

type Session = { id: string; userId: string };
function authorizedScope(session: Session, vaultId: string, keyVersion: number) {
  return sql`${sessionCondition(session.id, session.userId)}
    and exists(select 1 from users u join vaults v on v.user_id=u.id
      where u.id=${session.userId} and u.min_device_suite=2 and v.id=${vaultId}
      and v.kind='notes' and v.deleted=0 and v.key_version=${keyVersion})`;
}
function personalScope(session: Session, vaultId: string, keyVersion: number) {
  return sql`user_id=${session.userId} and vault_id=${vaultId}
    and ${authorizedScope(session, vaultId, keyVersion)}
    and (object_key=user_id || '/' || id or instr(object_key,user_id || '/' || id || '/')=1)`;
}

export async function migrationFiles(
  binding: D1Database,
  session: Session,
  { vaultId, keyVersion, after }: { vaultId: string; keyVersion: number; after: string },
) {
  const db = drizzle(binding, { casing: "snake_case" });
  const rows = db
    .select({ id: attachments.id })
    .from(attachments)
    .where(sql`${personalScope(session, vaultId, keyVersion)} and id>${after}`)
    .orderBy(attachments.id)
    .limit(64);
  const receipts = db
    .select({ key: attachmentAttempts.objectKey })
    .from(attachmentAttempts)
    .where(sql`user_id=${session.userId} and id='delete:'||object_key and instr(object_key,user_id||'/avatar/')<>1 and instr(object_key,user_id||'/profile-avatar/')<>1 and created_at=0
      and instr(object_key,${session.userId}||'/')=1 and ${sessionCondition(session.id, session.userId)}
      and not exists (select 1 from attachments a where a.object_key=attachment_attempts.object_key)`)
    .limit(8);
  const [authorized, page, cleanup] = await db.batch([
    db
      .select({ id: vaults.id })
      .from(vaults)
      .where(sql`id=${vaultId} and ${authorizedScope(session, vaultId, keyVersion)}`),
    rows,
    receipts,
  ]);
  if (!authorized.length) return;
  return { ids: page.map((row) => row.id), receipts: cleanup };
}

export async function replaceAttachment(
  binding: D1Database,
  session: Session,
  asset: Attachment,
  { previous, next, bytes }: { previous: string; next: string; bytes: number },
) {
  const db = drizzle(binding, { casing: "snake_case" });
  const update = db
    .update(attachments)
    .set({ objectKey: next })
    .where(
      sql`${personalScope(session, asset.vaultId, asset.keyVersion)} and id=${asset.id} and object_key=${previous}
      and not exists(select 1 from attachments other where other.object_key=${previous} and other.id<>${asset.id})`,
    );
  const [changed] = await db
    .batch([
      update,
      chargeWrite(db, writeCost("file", session.userId, asset.vaultId, bytes)),
      db
        .insert(attachmentAttempts)
        .select(sql`select ${"delete:" + previous},${session.userId},${previous},0
      where exists(select 1 from attachments where id=${asset.id} and object_key=${next})`)
        .onConflictDoNothing(),
    ])
    .catch(handleBudgetError);
  return changed.meta.changes === 1;
}
