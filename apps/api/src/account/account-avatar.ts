import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { deleteAttachmentObject, finishAttachment, reserveAttachment } from "@veylo/db";
import { attachmentSchema, idSchema } from "@veylo/shared";
import { accountAvatarDeleteSchema, accountAvatarUpdateSchema } from "@veylo/shared/requests";
import { accounts, currentSession, type Ctx } from "../context";
import { erasureEnabled } from "./erasure";

export async function updateAccountAvatarHandler(c: Ctx) {
  const { expectedUserId, encryptedAvatar, asset } = v.parse(
    accountAvatarUpdateSchema,
    await c.req.json(),
  );
  const session = currentSession(c);
  if (expectedUserId !== session.userId) {
    throw new HTTPException(400, { message: "ACCOUNT_MISMATCH" });
  }
  const db = accounts(c);
  const vault = await db.vault(session.userId, asset.vaultId);
  if (!vault || vault.deleted || vault.kind !== "notes" || vault.userId !== session.userId) {
    throw new HTTPException(404);
  }
  if (asset.keyVersion !== vault.keyVersion) {
    throw new HTTPException(422, { message: "KEY_REFRESH_REQUIRED" });
  }
  const serialized = JSON.stringify(asset);
  const bytes = new TextEncoder().encode(serialized).byteLength;
  await db.checkAttachmentBudget(session.userId, asset.vaultId, bytes);
  const objectKey = `${session.userId}/avatar/${asset.id}/${crypto.randomUUID()}`;
  const attempt = erasureEnabled(c)
    ? await reserveAttachment(c.env.DB, session.userId, objectKey)
    : undefined;
  let storedInR2 = false;
  let committed = false;
  try {
    const put = await c.env.FILES.put(objectKey, serialized, {
      httpMetadata: { contentType: "application/octet-stream" },
      onlyIf: { etagDoesNotMatch: "*" },
    });
    if (!put) throw new HTTPException(409);
    storedInR2 = true;
    const result = await db.updateAccountAvatar(session.userId, {
      encryptedAvatar,
      avatarId: asset.id,
      vaultId: asset.vaultId,
      keyVersion: asset.keyVersion,
      objectKey,
      bytes,
    });
    if (!result.updated) {
      throw new HTTPException(422, { message: "KEY_REFRESH_REQUIRED" });
    }
    committed = true;
    if (result.previousObjectKey) {
      await deleteAttachmentObject(c.env.DB, c.env.FILES, result.previousObjectKey);
    }
    return c.json({ ok: true });
  } finally {
    if (storedInR2 && !committed) await c.env.FILES.delete(objectKey);
    if (attempt) await finishAttachment(c.env.DB, attempt);
  }
}

export async function deleteAccountAvatarHandler(c: Ctx) {
  const { expectedUserId } = v.parse(accountAvatarDeleteSchema, await c.req.json());
  const session = currentSession(c);
  if (expectedUserId !== session.userId) {
    throw new HTTPException(400, { message: "ACCOUNT_MISMATCH" });
  }
  const result = await accounts(c).deleteAccountAvatar(session.userId);
  if (result.previousObjectKey) {
    await deleteAttachmentObject(c.env.DB, c.env.FILES, result.previousObjectKey);
  }
  return c.json({ ok: true });
}

export async function getAccountAvatarHandler(c: Ctx) {
  const id = v.parse(idSchema, c.req.param("id"));
  const session = currentSession(c);
  const db = accounts(c);
  const record = await db.accountAvatarAttachment(session.userId, id);
  if (!record) throw new HTTPException(404, { message: "ATTACHMENT_NOT_FOUND" });
  const file = await c.env.FILES.get(record.objectKey);
  if (!file) throw new HTTPException(502, { message: "ATTACHMENT_STORAGE_MISSING" });
  const asset = v.parse(attachmentSchema, JSON.parse(await file.text()));
  await db.assertAuthorized(session.userId);
  return c.json(asset);
}
