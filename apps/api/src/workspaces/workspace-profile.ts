import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { deleteAttachmentObject, finishAttachment, reserveAttachment } from "@veylo/db";
import { attachmentSchema, idSchema } from "@veylo/shared";
import { type AvatarAttachment, workspaceProfileUpdateSchema } from "@veylo/shared/requests";
import { erasureEnabled } from "../account/erasure";
import { accounts, currentSession, type Ctx } from "../context";

export async function cleanupOrphanedProfileAvatars(
  c: Ctx,
  workspaceId: string,
  candidates?: { id: string; objectKey: string }[],
) {
  if (!candidates || candidates.length === 0) return;
  const db = accounts(c);
  await db.removeOrphanedProfileAttachments(
    workspaceId,
    candidates.map((row) => row.id),
  );
  const remaining = new Set(
    (await db.workspaceProfileAvatarKeys(workspaceId)).map((row) => row.objectKey),
  );
  await Promise.all(
    candidates
      .filter((row) => !remaining.has(row.objectKey))
      .map((row) => deleteAttachmentObject(c.env.DB, c.env.FILES, row.objectKey)),
  );
}

async function uploadProfileAvatar(
  c: Ctx,
  params: { workspaceId: string; userId: string; ownerId: string; avatar: AvatarAttachment },
) {
  const { workspaceId, userId, ownerId, avatar } = params;
  const serialized = JSON.stringify(avatar);
  const bytes = new TextEncoder().encode(serialized).byteLength;
  await accounts(c).checkAttachmentBudget(userId, workspaceId, bytes);
  const objectKey = `${ownerId}/profile-avatar/${workspaceId}/${userId}/${avatar.id}/${crypto.randomUUID()}`;
  const attempt = erasureEnabled(c)
    ? await reserveAttachment(c.env.DB, ownerId, objectKey)
    : undefined;
  try {
    const put = await c.env.FILES.put(objectKey, serialized, {
      httpMetadata: { contentType: "application/octet-stream" },
      onlyIf: { etagDoesNotMatch: "*" },
    });
    if (!put) throw new HTTPException(409);
    return { id: avatar.id, ownerId, objectKey, bytes, attempt };
  } catch (error) {
    if (attempt) await finishAttachment(c.env.DB, attempt);
    throw error;
  }
}

function mapProfileFailure(
  c: Ctx,
  result:
    | { ok: false; reason: "forbidden" | "rotation_pending" | "key_mismatch" }
    | { ok: false; reason: "conflict"; revision: number; keyVersion: number },
) {
  if (result.reason === "rotation_pending") {
    throw new HTTPException(409, { message: "WORKSPACE_ROTATION_PENDING" });
  }
  if (result.reason === "key_mismatch") {
    throw new HTTPException(422, { message: "KEY_REFRESH_REQUIRED" });
  }
  if (result.reason === "conflict") {
    return c.json(
      { error: "PROFILE_CONFLICT", revision: result.revision, keyVersion: result.keyVersion },
      409,
    );
  }
  throw new HTTPException(403);
}

export async function updateWorkspaceProfileHandler(c: Ctx) {
  const workspaceId = v.parse(idSchema, c.req.param("id"));
  const input = v.parse(workspaceProfileUpdateSchema, await c.req.json());
  const userId = currentSession(c).userId;
  const db = accounts(c);
  const vault = await db.vault(userId, workspaceId);
  if (!vault || vault.deleted || vault.kind !== "workspace") throw new HTTPException(403);
  if (input.avatar && input.avatar.vaultId !== workspaceId) {
    throw new HTTPException(400, { message: "WORKSPACE_MISMATCH" });
  }
  const profileBytes = new TextEncoder().encode(JSON.stringify(input.ciphertext)).byteLength;
  const uploaded = input.avatar
    ? await uploadProfileAvatar(c, {
        workspaceId,
        userId,
        ownerId: vault.userId,
        avatar: input.avatar,
      })
    : undefined;
  let committed = false;
  try {
    const result = await db.upsertWorkspaceMemberProfile(userId, workspaceId, {
      keyVersion: input.keyVersion,
      baseRevision: input.baseRevision,
      revision: input.revision,
      ciphertext: input.ciphertext,
      avatar: uploaded
        ? {
            id: uploaded.id,
            ownerId: uploaded.ownerId,
            objectKey: uploaded.objectKey,
            bytes: uploaded.bytes,
          }
        : null,
      bytes: profileBytes,
    });
    if (!result.ok) return mapProfileFailure(c, result);
    committed = true;
    if (result.previousObjectKey) {
      await deleteAttachmentObject(c.env.DB, c.env.FILES, result.previousObjectKey);
    }
    return c.json({ ok: true, revision: result.revision, updatedAt: result.updatedAt });
  } finally {
    if (uploaded && !committed) await c.env.FILES.delete(uploaded.objectKey);
    if (uploaded?.attempt) await finishAttachment(c.env.DB, uploaded.attempt);
  }
}

export async function getWorkspaceMemberAvatarHandler(c: Ctx) {
  const workspaceId = v.parse(idSchema, c.req.param("id"));
  const targetUserId = v.parse(idSchema, c.req.param("userId"));
  const avatarId = v.parse(idSchema, c.req.param("avatarId"));
  const actorId = currentSession(c).userId;
  const db = accounts(c);
  const record = await db.workspaceMemberAvatarAttachment(
    actorId,
    workspaceId,
    targetUserId,
    avatarId,
  );
  if (!record) throw new HTTPException(404, { message: "ATTACHMENT_NOT_FOUND" });
  const file = await c.env.FILES.get(record.objectKey);
  if (!file) throw new HTTPException(502, { message: "ATTACHMENT_STORAGE_MISSING" });
  const asset = v.parse(attachmentSchema, JSON.parse(await file.text()));
  await db.assertAuthorized(actorId);
  const stillValid = await db.workspaceMemberAvatarAttachment(
    actorId,
    workspaceId,
    targetUserId,
    avatarId,
  );
  if (!stillValid) throw new HTTPException(404, { message: "ATTACHMENT_NOT_FOUND" });
  return c.json(asset);
}
