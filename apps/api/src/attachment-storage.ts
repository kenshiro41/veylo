import { HTTPException } from "hono/http-exception";
import { accounts, currentSession, type Ctx } from "./context";

export const attachmentEncoder = new TextEncoder();

export async function downloadAttachment(
  c: Ctx,
  lookup: () => Promise<{ objectKey: string } | undefined>,
) {
  const record = await lookup();
  if (!record) throw new HTTPException(404, { message: "ATTACHMENT_NOT_FOUND" });
  const file = await c.env.FILES.get(record.objectKey);
  if (!file) throw new HTTPException(502, { message: "ATTACHMENT_STORAGE_MISSING" });

  // Recheck both the session and the exact registration after R2, even for a 304.
  if ((await lookup())?.objectKey !== record.objectKey) {
    await file.body.cancel();
    await accounts(c).assertAuthorized(currentSession(c).userId);
    throw new HTTPException(404, { message: "ATTACHMENT_NOT_FOUND" });
  }
  const condition = c.req.header("If-None-Match");
  const matches =
    condition?.trim() === "*" ||
    condition?.split(",").some((tag) => tag.trim().replace(/^W\//, "") === file.httpEtag);
  if (matches) await file.body.cancel();
  c.header("Cache-Control", "private, no-cache");
  c.header("ETag", file.httpEtag);
  c.header("Content-Type", "application/json");
  return matches ? c.body(null, 304) : c.body(file.body);
}
