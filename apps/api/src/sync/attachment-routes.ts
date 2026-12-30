import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { finishAttachment, reserveAttachment } from "@veylo/db";
import { type Attachment, attachmentSchema, idSchema } from "@veylo/shared";
import { erasureEnabled } from "../account/erasure";
import { currentSession, type Ctx, accounts } from "../context";

async function storeImmutableAttachment(c: Ctx, id: string, objectKey: string, asset: Attachment) {
  let currentObjectKey = objectKey;
  const db = accounts(c);
  await db.assertAuthorized(currentSession(c).userId);
  const registered = await db.attachment(id);
  if (registered && registered.vaultId !== asset.vaultId) {
    throw new HTTPException(409, { message: "IMMUTABLE_FILE" });
  }
  currentObjectKey = registered?.objectKey ?? `${currentObjectKey}/${crypto.randomUUID()}`;
  const serialized = JSON.stringify(asset);
  const bytes = new TextEncoder().encode(serialized).byteLength;
  const existing = await c.env.FILES.get(currentObjectKey);
  if (existing && (await existing.text()) !== serialized) {
    throw new HTTPException(409, { message: "IMMUTABLE_FILE" });
  }
  let attempt: string | undefined;
  if (!existing) {
    if (!registered) await db.checkAttachmentBudget(currentSession(c).userId, asset.vaultId, bytes);
    if (erasureEnabled(c)) {
      attempt = await reserveAttachment(c.env.DB, objectKey.split("/")[0], currentObjectKey);
    }
    const stored = await c.env.FILES.put(currentObjectKey, serialized, {
      httpMetadata: { contentType: "application/octet-stream" },
      onlyIf: { etagDoesNotMatch: "*" },
    });
    if (!stored) throw new HTTPException(409);
  }
  return { objectKey: currentObjectKey, created: !existing, bytes, attempt };
}
async function uploadAttachment(c: Ctx, asset: Attachment, ownerId: string, objectKey: string) {
  const { id } = asset;
  const userId = currentSession(c).userId;
  const db = accounts(c);
  const upload = await storeImmutableAttachment(c, id, objectKey, asset);
  try {
    const stored = await db.addAttachment(
      {
        id,
        userId: ownerId,
        vaultId: asset.vaultId,
        objectKey: upload.objectKey,
        createdAt: Date.now(),
      },
      asset.keyVersion,
      userId,
      upload.bytes,
    );
    if (stored.meta.changes === 0) {
      await db.assertAuthorized(userId);
      const current = await db.vault(userId, asset.vaultId);
      if (!current || current.deleted) throw new HTTPException(404);
      if (!current.writable) {
        throw new HTTPException(403, { message: "WORKSPACE_READ_ONLY" });
      }
      if (current.keyVersion !== asset.keyVersion || !(await db.attachment(id))) {
        throw new HTTPException(422, { message: "KEY_REFRESH_REQUIRED" });
      } // Another request may have registered the same immutable attachment first.
      await repairAttachment(c, asset, objectKey);
    }
  } finally {
    const registered = await db.attachment(id);
    if (upload.created && registered?.objectKey !== upload.objectKey) {
      await c.env.FILES.delete(upload.objectKey);
    }
    if (upload.attempt) await finishAttachment(c.env.DB, upload.attempt);
  }
}

export async function putAttachment(c: Ctx) {
  const asset = v.parse(attachmentSchema, await c.req.json());
  const id = v.parse(idSchema, c.req.param("id"));
  const userId = currentSession(c).userId;
  const db = accounts(c);
  const vault = await db.vault(userId, asset.vaultId);
  if (asset.id !== id || !vault || vault.deleted || !["notes", "workspace"].includes(vault.kind)) {
    throw new HTTPException(404);
  }
  if (!vault.writable) throw new HTTPException(403, { message: "WORKSPACE_READ_ONLY" });
  if (asset.keyVersion !== vault.keyVersion) {
    throw new HTTPException(422, { message: "KEY_REFRESH_REQUIRED" });
  }
  const ownerId = vault.userId;
  const objectKey = `${ownerId}/${id}${asset.keyVersion === 1 ? "" : `/${asset.keyVersion}`}`;
  await uploadAttachment(c, asset, ownerId, objectKey);
  return c.json({ id });
}

export async function getAttachment(c: Ctx) {
  const id = v.parse(idSchema, c.req.param("id"));
  const db = accounts(c);
  const userId = currentSession(c).userId;
  const attachment = await db.attachment(id);
  if (!attachment || !(await db.vault(userId, attachment.vaultId))) {
    throw new HTTPException(404, { message: "ATTACHMENT_NOT_FOUND" });
  }
  const file = await c.env.FILES.get(attachment.objectKey);
  if (!file) throw new HTTPException(502, { message: "ATTACHMENT_STORAGE_MISSING" });
  const asset = v.parse(attachmentSchema, JSON.parse(await file.text()));
  await db.assertAuthorized(userId);
  const current = await db.vault(userId, attachment.vaultId);
  if (!current || current.deleted) {
    throw new HTTPException(404, { message: "ATTACHMENT_NOT_FOUND" });
  }
  return c.json(asset);
}

async function repairAttachment(c: Ctx, asset: Attachment, objectKey: string) {
  const { id } = asset;
  const repair = await storeImmutableAttachment(c, id, objectKey, asset);
  // A concurrent retirement can win between the registration check and a repair PUT.
  const retired =
    repair.created && (await accounts(c).attachment(id))?.objectKey !== repair.objectKey;
  if (retired) {
    await c.env.FILES.delete(repair.objectKey);
  }
  if (repair.attempt) await finishAttachment(c.env.DB, repair.attempt);
  if (retired) throw new HTTPException(409, { message: "ATTACHMENT_RETIRED" });
}
