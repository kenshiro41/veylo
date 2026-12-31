import type { D1Database } from "@cloudflare/workers-types";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { sessionCondition } from "./authorization";
import { attachments, attachmentRetirements } from "./schema";

export async function retireAttachments(
  binding: D1Database,
  session: { id: string; userId: string },
  input: { vaultId: string; cursor: number; ids: string[] },
) {
  const db = drizzle(binding, { casing: "snake_case" });
  const { vaultId, cursor } = input;
  const { userId } = session;
  const ids = JSON.stringify(input.ids);
  const retire = db
    .insert(attachmentRetirements)
    .select(sql`
 select a.id,a.user_id,a.vault_id,a.object_key,${Date.now()},null
 from attachments a join vaults v on v.id=a.vault_id
 where a.id in (select value from json_each(${ids})) and a.user_id=${userId}
 and v.id=${vaultId} and v.user_id=${userId} and v.kind='notes' and v.deleted=0
 and ${sessionCondition(session.id, userId)}
 and (select count(*) from devices where user_id=${userId} and status='approved')=1
 and (select max(cursor) from sync_events where user_id=${userId} and workspace_id is null)=${cursor}
 and exists(select 1 from sync_events where vault_id=${vaultId} and user_id=${userId}
 and navigation_changed=1 and json_extract(ciphertext,'$.navigation.purged')=1)
 and not exists(select 1 from attachments other where other.object_key=a.object_key and other.id<>a.id)
 and instr(a.object_key, ${userId} || '/' || a.id || '/')=1
 and not exists(select 1 from users where avatar_id=a.id)
 and not exists(select 1 from workspace_member_profiles where avatar_id=a.id)
 `)
    .onConflictDoNothing();
  const remove = db
    .delete(attachments)
    .where(sql`user_id=${userId} and vault_id=${vaultId} and id in (select value from json_each(${ids}))
 and exists(select 1 from attachment_retirements r where r.id=attachments.id and r.object_key=attachments.object_key)`)
    .returning({ id: attachments.id, objectKey: attachments.objectKey });
  const [, rows] = await db.batch([retire, remove]);
  return rows;
}
