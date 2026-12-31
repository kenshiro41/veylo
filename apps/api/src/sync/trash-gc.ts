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
  for (const row of rows) {
    try {
      await env.FILES.delete(row.objectKey);
      await env.DB.prepare(
        "update attachment_retirements set deleted_at=? where id=? and deleted_at is null",
      )
        .bind(Date.now(), row.id)
        .run();
    } catch {
      // Keep it pending for the next scheduled attempt.
    }
  }
}
