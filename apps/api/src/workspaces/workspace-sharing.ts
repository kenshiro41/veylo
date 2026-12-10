import { HTTPException } from "hono/http-exception";
import { tokenHash } from "@veylo/auth";
import { keyHistoryDigestMatches } from "@veylo/crypto";
import { type D1AccountRepository } from "@veylo/db";
import {
  type WorkspaceInvitationCreateBody,
  type WorkspaceJoinBody,
  type WorkspaceStopSharingBody,
} from "@veylo/shared/requests";
import { requireCurrentAccess } from "./workspace-access";

export async function stopWorkspaceSharing(
  { db, recentDb }: { db: D1AccountRepository; recentDb: D1AccountRepository },
  userId: string,
  id: string,
  { access, metadata, baseVersion, history }: WorkspaceStopSharingBody,
) {
  const vault = await db.vault(userId, id);
  if (!vault || vault.userId !== userId || vault.kind !== "workspace" || vault.deleted) {
    throw new HTTPException(403);
  }
  await requireCurrentAccess(db, userId, access);
  if (history && (history.vaultId !== id || !(await keyHistoryDigestMatches(history)))) {
    throw new HTTPException(400, { message: "VAULT_IDENTITY_MISMATCH" });
  }
  if (
    !(await recentDb.stopSharing(
      userId,
      { id, ownerId: userId, access, metadata, ...(history ? { history } : {}) },
      baseVersion,
    ))
  ) {
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  }
}

export async function createWorkspaceInvitation(
  db: D1AccountRepository,
  userId: string,
  workspaceId: string,
  { id, token, encryptedKey, keyVersion, role, historyDigest }: WorkspaceInvitationCreateBody,
) {
  if (historyDigest && encryptedKey.data.length !== 64) {
    throw new HTTPException(400, { message: "VAULT_IDENTITY_MISMATCH" });
  }
  const expiresAt = Date.now() + 7 * 86400000;
  const result = await db.addInvitation(
    { id, workspaceId, tokenHash: await tokenHash(token), encryptedKey, expiresAt, role },
    keyVersion,
    userId,
    historyDigest,
  );
  if (result.meta.changes !== 1) throw new HTTPException(409, { message: "KEY_CONFLICT" });
  return { expiresAt };
}

export async function joinWorkspace(
  db: D1AccountRepository,
  userId: string,
  { id, token, membershipId, access, keyVersion, historyDigest }: WorkspaceJoinBody,
) {
  if (
    (historyDigest && access.wrappedKey.data.length !== 64) ||
    access.membershipId !== membershipId
  ) {
    throw new HTTPException(400, { message: "VAULT_IDENTITY_MISMATCH" });
  }
  await requireCurrentAccess(db, userId, access);
  const input = {
    membershipId,
    access,
    keyVersion,
    ...(historyDigest ? { historyDigest } : {}),
  };
  if (await db.joinWorkspace(userId, id, await tokenHash(token), input)) return;
  await requireCurrentAccess(db, userId, access);
  throw new HTTPException(409, { message: "INVITATION_UNAVAILABLE" });
}
