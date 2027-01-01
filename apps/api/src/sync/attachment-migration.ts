import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import {
  deleteAttachmentObject,
  finishAttachment,
  migrationFiles,
  replaceAttachment,
  reserveAttachment,
} from "@veylo/db";
import { attachmentSchema, idSchema } from "@veylo/shared";
import { attachmentEncoder } from "../attachment-storage";
import { accounts, currentSession, type Ctx } from "../context";

export async function listMigrationFiles(c: Ctx) {
  const session = currentSession(c);
  const vaultId = v.parse(idSchema, c.req.query("vaultId"));
  const after = v.parse(v.optional(idSchema), c.req.query("after")) ?? "";
  const keyVersion = v.parse(
    v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    Number(c.req.query("keyVersion")),
  );
  const page = await migrationFiles(c.env.DB, session, { vaultId, keyVersion, after });
  if (!page) throw new HTTPException(409);
  const { ids, receipts } = page;
  if (receipts.length) {
    for (const { key } of receipts) await deleteAttachmentObject(c.env.DB, c.env.FILES, key);
    const pending = await migrationFiles(c.env.DB, session, { vaultId, keyVersion, after });
    if (!pending || pending.receipts.length) throw new HTTPException(503);
  }
  return c.json(ids);
}

export async function migrateAttachment(c: Ctx) {
  const session = currentSession(c);
  const db = accounts(c);
  const { asset, iv } = v.parse(
    v.strictObject({ asset: attachmentSchema, iv: v.pipe(v.string(), v.length(16)) }),
    await c.req.json(),
  );
  const registered = await db.attachmentForUpload(session.userId, asset.id);
  const prefix = `${session.userId}/${asset.id}/`;
  if (
    asset.id !== c.req.param("id") ||
    registered?.userId !== session.userId ||
    registered.vaultId !== asset.vaultId ||
    (!registered.objectKey.startsWith(prefix) && registered.objectKey !== prefix.slice(0, -1))
  ) {
    throw new HTTPException(404);
  }
  const vault = await db.vault(session.userId, asset.vaultId);
  if (
    vault?.kind !== "notes" ||
    vault.deleted ||
    vault.userId !== session.userId ||
    vault.keyVersion !== asset.keyVersion
  ) {
    throw new HTTPException(409);
  }
  const previous = registered.objectKey;
  const stored = await c.env.FILES.get(previous);
  if (!stored) throw new HTTPException(502, { message: "ATTACHMENT_STORAGE_MISSING" });
  const old = v.parse(attachmentSchema, JSON.parse(await stored.text()));
  if (
    old.id !== asset.id ||
    old.vaultId !== asset.vaultId ||
    old.content.iv !== iv ||
    old.keyVersion >= asset.keyVersion
  ) {
    throw new HTTPException(409);
  }
  const encoded = attachmentEncoder.encode(JSON.stringify(asset));
  await db.checkAttachmentBudget(session.userId, asset.vaultId, encoded.length);
  const next = `${prefix}${asset.keyVersion}/${crypto.randomUUID()}`;
  const attempt = await reserveAttachment(c.env.DB, session.userId, next);
  let created = false;
  try {
    const saved = await c.env.FILES.put(next, encoded, {
      onlyIf: { etagDoesNotMatch: "*" },
      httpMetadata: { contentType: "application/octet-stream" },
    });
    if (!saved) throw new HTTPException(409);
    created = true;
    if (
      !(await replaceAttachment(c.env.DB, session, asset, {
        previous,
        next,
        bytes: encoded.length,
      }))
    ) {
      throw new HTTPException(409);
    }
  } finally {
    // Check the durable pointer even if the commit response was lost.
    if (created && (await db.attachment(asset.id))?.objectKey !== next) {
      await c.env.FILES.delete(next);
    }
    await finishAttachment(c.env.DB, attempt);
  }
  await deleteAttachmentObject(c.env.DB, c.env.FILES, previous);
  return c.json(asset.id);
}
