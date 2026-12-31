import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { envelopeSchema, idSchema } from "@veylo/shared";
import { rejectRestoredAccount } from "../account/erasure";
import { currentSession, type AppEnv, type Ctx, accounts } from "../context";

const createSchema = v.strictObject({
  id: idSchema,
  vaultId: idSchema,
  pageId: idSchema,
  envelope: v.pipe(
    envelopeSchema,
    v.check((value) => value.data.length >= 22),
  ),
  expiresAt: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0))),
});
export const shareRoutes = new Hono<AppEnv>();

shareRoutes.post("/api/shares", async (c) => {
  const input = v.parse(createSchema, await c.req.json());
  const { userId } = currentSession(c);
  const createdAt = Date.now();
  if (input.expiresAt !== null && input.expiresAt <= createdAt) {
    throw new HTTPException(422, { message: "INVALID_EXPIRY" });
  }
  const ok = await accounts(c).createShare({ ...input, userId, createdAt });
  if (!ok) throw new HTTPException(403, { message: "SHARE_NOT_ALLOWED" });
  return c.json({ id: input.id });
});
shareRoutes.get("/api/shares", async (c) => {
  const vaultId = v.parse(idSchema, c.req.query("vaultId"));
  const pageId = v.parse(v.optional(idSchema), c.req.query("pageId"));
  return c.json({
    shares: await accounts(c).listShares(currentSession(c).userId, vaultId, pageId),
  });
});
shareRoutes.delete("/api/shares/:id", async (c) => {
  const ok = await accounts(c).deleteShare(
    v.parse(idSchema, c.req.param("id")),
    currentSession(c).userId,
  );
  if (!ok) throw new HTTPException(404);
  return c.json({ ok: true });
});

export async function getPublicShare(c: Ctx) {
  const row = await accounts(c).share(v.parse(idSchema, c.req.param("id")));
  if (!row || row.envelope === null || (row.expiresAt !== null && row.expiresAt <= Date.now())) {
    throw new HTTPException(404);
  }
  await rejectRestoredAccount(c, row.userId);
  return c.json({ envelope: row.envelope }, 200, {
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
  });
}
