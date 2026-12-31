import type { D1Database } from "@cloudflare/workers-types";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { databaseNow } from "./authorization";
import { erasures, attachmentAttempts } from "./schema";

type Files = {
  delete(key: string): Promise<void>;
  list?(options: { prefix: string; limit: number }): Promise<{ objects: unknown[] }>;
};
const repo = (db: D1Database) => drizzle(db, { casing: "snake_case" });

// Reserve before PUT, including a repair of a missing registered object.
export async function reserveAttachment(db: D1Database, userId: string, objectKey: string) {
  const id = crypto.randomUUID();
  const result = await repo(db)
    .insert(attachmentAttempts)
    .select(sql`select ${id},${userId},${objectKey},${databaseNow}
 where exists(select 1 from users where id=${userId})
 and not exists(select 1 from erasures where user_id=${userId} and phase in ('pending','complete'))`)
    .run();
  if (!result.meta.changes) throw new Error("SESSION_EXPIRED");
  return id;
}

export async function finishAttachment(
  db: D1Database,
  id: string,
  outcome: "done" | "retry" = "done",
) {
  // A finished PUT with uncertain registration still needs a key for eventual purge.
  if (outcome === "retry") {
    await repo(db)
      .update(attachmentAttempts)
      .set({ createdAt: 0 })
      .where(sql`id=${id}`);
    return;
  }
  await repo(db)
    .delete(attachmentAttempts)
    .where(sql`id=${id}`);
}

// Keep a deletion receipt until R2 confirms removal. The erasure drain can
// retry receipts left behind by a transient storage failure.
export async function deleteAttachmentObject(db: D1Database, files: Files, objectKey: string) {
  try {
    await files.delete(objectKey);
    await finishAttachment(db, "delete:" + objectKey);
  } catch {
    // The durable receipt survives either failure.
  }
}

async function removeObjects(db: D1Database, files: Files, user: string) {
  const store = repo(db);
  const rows = await store.all<{ key: string; unsafe: number }>(sql`
 with targets as (
 select object_key as key from attachments where user_id=${user}
 union all select object_key from attachment_retirements where user_id=${user} and deleted_at is null
 union all select object_key from attachment_attempts where user_id=${user}
 ) select key, exists(select 1 from attachments a left join vaults v on v.id=a.vault_id
 where a.object_key=targets.key and (a.user_id<>${user} or v.user_id is not ${user}))
 or exists(select 1 from attachment_attempts where object_key=targets.key and user_id<>${user}) as unsafe
 from targets limit 8`);
  for (const { key, unsafe } of rows) {
    if (unsafe || !key.startsWith(user + "/")) throw new Error("ERASURE_OWNERSHIP");
  }
  const keys = new Set(rows.map(({ key }) => key));
  const results = await Promise.allSettled(
    Array.from(keys, async (key) => {
      await files.delete(key);
      return key;
    }),
  );
  const removed = results.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  if (removed.length) {
    const json = JSON.stringify(removed);
    // Deleting avatars queues receipts via trigger, so clear attempts last.
    await db.batch([
      db
        .prepare(
          "delete from attachment_retirements where user_id=? and object_key in (select value from json_each(?))",
        )
        .bind(user, json),
      db
        .prepare(
          "delete from attachments where user_id=? and object_key in (select value from json_each(?))",
        )
        .bind(user, json),
      db
        .prepare(
          "delete from attachment_attempts where user_id=? and object_key in (select value from json_each(?))",
        )
        .bind(user, json),
    ]);
  }
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
  return rows.length > 0;
}

async function purge(db: D1Database, files: Files, user: string) {
  const store = repo(db);
  if (await removeObjects(db, files, user)) return;
  if (files.list && (await files.list({ prefix: user + "/", limit: 1 })).objects.length) {
    throw new Error("ERASURE_UNRESOLVED_OBJECT");
  }
  await db
    .prepare("delete from attachment_retirements where user_id=? and deleted_at is not null")
    .bind(user)
    .run();
  const result = await db
    .prepare(`delete from sync_events where cursor in (
 select cursor from sync_events where user_id=? and vault_id in
 (select id from vaults where user_id=?) limit 128)`)
    .bind(user, user)
    .run();
  if (result.meta.changes) return;
  await store.update(erasures).set({ phase: "complete", retryAt: 0 })
    .where(sql`user_id=${user} and phase='pending'
 and not exists(select 1 from attachments where user_id=${user})
 and not exists(select 1 from attachment_attempts where user_id=${user})
 and not exists(select 1 from sync_events where user_id=${user})`);
}

export async function drainErasure(db: D1Database, files: Files) {
  const store = repo(db);
  // Acquire one due job. Expired leases can safely repeat all operations.
  const jobs = await store
    .update(erasures)
    .set({ retryAt: sql`${databaseNow}+60000` })
    .where(sql`user_id=(select user_id from erasures where phase='pending' and retry_at<=${databaseNow}
 and not exists(select 1 from attachment_attempts where user_id=erasures.user_id and created_at>${databaseNow}-300000)
 order by retry_at limit 1)`)
    .returning({ user: erasures.userId, lease: erasures.retryAt });
  const job = jobs.at(0);
  if (!job) return false;
  await purge(db, files, job.user);
  await store
    .update(erasures)
    .set({ retryAt: 0 })
    .where(sql`user_id=${job.user} and retry_at=${job.lease} and phase='pending'`);
  return true;
}
