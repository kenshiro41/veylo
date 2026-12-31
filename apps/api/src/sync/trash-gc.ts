import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { retireAttachments } from "@veylo/db";
import { type Ctx, currentSession } from "../context";

const inputSchema = v.object({
  vaultId: v.pipe(v.string(), v.uuid()),
  cursor: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  ids: v.pipe(v.array(v.pipe(v.string(), v.uuid())), v.maxLength(50)),
});

/** Retire attachment registrations after the client has authenticated every page revision. */
export async function collectTrashAttachments(c: Ctx, input: unknown) {
  const body = v.parse(inputSchema, input);
  if (new Set(body.ids).size !== body.ids.length) {
    throw new HTTPException(400, { message: "DUPLICATE_ATTACHMENT" });
  }
  const rows = await retireAttachments(c.env.DB, currentSession(c), body);
  await removeObjects(c.env, rows);
  return { removed: rows.map((row) => row.id) };
}

export async function drainTrashAttachments(env: Ctx["env"]) {
  const rows = await env.DB.prepare(
    "select id,object_key as objectKey from attachment_retirements where deleted_at is null order by created_at limit 32",
  ).all<{ id: string; objectKey: string }>();
  await removeObjects(env, rows.results);
}

async function removeObjects(env: Ctx["env"], rows: { id: string; objectKey: string }[]) {
  const results = await Promise.allSettled(
    rows.map(async (row) => {
      await env.FILES.delete(row.objectKey);
      return row;
    }),
  );
  const removed = results.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  if (!removed.length) return;
  try {
    await env.DB.prepare(
      `update attachment_retirements set deleted_at=? where deleted_at is null
        and (id, object_key) in (select json_extract(value, '$.id'), json_extract(value, '$.objectKey') from json_each(?))`,
    )
      .bind(Date.now(), JSON.stringify(removed))
      .run();
  } catch {
    // R2 deletion is idempotent. Pending receipts will be retried together.
  }
}
