import { type SQL, and, eq, ne, sql } from "drizzle-orm";
import { type DrizzleD1Database } from "drizzle-orm/d1";
import { type Envelope, type Workspace, type WorkspaceMemberProfile } from "@veylo/shared";
import { vaultAccessCondition } from "./authorization";
import {
  attachments,
  keyHistorySegments,
  vaults,
  workspaceMemberProfiles,
  workspaceMembers,
  workspaces,
} from "./schema";

type ProfileRowFields = {
  keyVersion: number | null;
  revision: number | null;
  ciphertext: Envelope | null;
  avatarId: string | null;
  updatedAt: number | null;
};

const currentHistoryJoin = and(
  eq(keyHistorySegments.vaultId, vaults.id),
  eq(keyHistorySegments.keyVersion, vaults.keyVersion),
);

function toWorkspaceMemberProfile(row: ProfileRowFields): WorkspaceMemberProfile | undefined {
  if (
    row.keyVersion === null ||
    row.revision === null ||
    row.ciphertext === null ||
    row.updatedAt === null
  ) {
    return undefined;
  }
  return {
    keyVersion: row.keyVersion,
    revision: row.revision,
    ciphertext: row.ciphertext,
    avatarId: row.avatarId,
    updatedAt: row.updatedAt,
  };
}

export async function listSharedWorkspacesWithProfiles(
  db: DrizzleD1Database,
  userId: string,
  authorized: SQL,
): Promise<Workspace[]> {
  const shared = await db
    .select({
      id: workspaces.id,
      ownerId: workspaces.ownerId,
      keyVersion: vaults.keyVersion,
      metadata: workspaces.metadata,
      access: workspaceMembers.access,
      role: workspaceMembers.role,
      membershipId: workspaceMembers.id,
      joinedKeyVersion: workspaceMembers.joinedKeyVersion,
      rotationPending: workspaces.rotationPending,
      grantRequired: sql<boolean>`${workspaces.lastRotationCheckpoint} is not null`,
      history: keyHistorySegments.segment,
      ownerProfileKeyVersion: workspaceMemberProfiles.keyVersion,
      ownerProfileRevision: workspaceMemberProfiles.revision,
      ownerProfileCiphertext: workspaceMemberProfiles.ciphertext,
      ownerProfileAvatarId: workspaceMemberProfiles.avatarId,
      ownerProfileUpdatedAt: workspaceMemberProfiles.updatedAt,
    })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .innerJoin(vaults, eq(vaults.id, workspaces.id))
    .leftJoin(keyHistorySegments, currentHistoryJoin)
    .leftJoin(
      workspaceMemberProfiles,
      and(
        eq(workspaceMemberProfiles.workspaceId, workspaces.id),
        eq(workspaceMemberProfiles.userId, workspaces.ownerId),
        eq(workspaceMemberProfiles.keyVersion, vaults.keyVersion),
      ),
    )
    .where(and(eq(workspaceMembers.userId, userId), eq(vaults.deleted, false), authorized));
  return shared.map((row) => {
    const ownerProfile = toWorkspaceMemberProfile({
      keyVersion: row.ownerProfileKeyVersion,
      revision: row.ownerProfileRevision,
      ciphertext: row.ownerProfileCiphertext,
      avatarId: row.ownerProfileAvatarId,
      updatedAt: row.ownerProfileUpdatedAt,
    });
    return {
      id: row.id,
      ownerId: row.ownerId,
      keyVersion: row.keyVersion,
      metadata: row.metadata,
      role: row.role,
      ...(row.history ? { history: row.history } : {}),
      ...(ownerProfile ? { ownerProfile } : {}),
      ...(row.ownerId !== userId || row.grantRequired
        ? { membershipId: row.membershipId, joinedKeyVersion: row.joinedKeyVersion }
        : {}),
      ...(row.grantRequired ? { grantRequired: true } : { access: row.access }),
      ...(row.rotationPending ? { rotationPending: row.rotationPending } : {}),
    };
  });
}

export async function listWorkspaceMembersWithProfiles(
  db: DrizzleD1Database,
  userId: string,
  workspaceId: string,
  authorized: SQL,
) {
  const rows = await db
    .select({
      id: workspaceMembers.id,
      userId: workspaceMembers.userId,
      role: workspaceMembers.role,
      profileKeyVersion: workspaceMemberProfiles.keyVersion,
      profileRevision: workspaceMemberProfiles.revision,
      profileCiphertext: workspaceMemberProfiles.ciphertext,
      profileAvatarId: workspaceMemberProfiles.avatarId,
      profileUpdatedAt: workspaceMemberProfiles.updatedAt,
    })
    .from(workspaceMembers)
    .innerJoin(vaults, eq(vaults.id, workspaceMembers.workspaceId))
    .leftJoin(
      workspaceMemberProfiles,
      and(
        eq(workspaceMemberProfiles.workspaceId, workspaceMembers.workspaceId),
        eq(workspaceMemberProfiles.userId, workspaceMembers.userId),
        eq(workspaceMemberProfiles.keyVersion, vaults.keyVersion),
      ),
    )
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        ne(workspaceMembers.userId, vaults.userId),
        eq(vaults.kind, "workspace"),
        eq(vaults.deleted, false),
        vaultAccessCondition(sql`${vaults.userId}`, workspaceId, userId),
        authorized,
      ),
    );
  return rows.map((row) => {
    const profile = toWorkspaceMemberProfile({
      keyVersion: row.profileKeyVersion,
      revision: row.profileRevision,
      ciphertext: row.profileCiphertext,
      avatarId: row.profileAvatarId,
      updatedAt: row.profileUpdatedAt,
    });
    return { id: row.id, userId: row.userId, role: row.role, ...(profile ? { profile } : {}) };
  });
}

export function workspaceMemberAvatarAttachmentRow(
  db: DrizzleD1Database,
  params: {
    actorId: string;
    workspaceId: string;
    targetUserId: string;
    avatarId: string;
    authorized: SQL;
  },
) {
  const { actorId, workspaceId, targetUserId, avatarId, authorized } = params;
  return db
    .select({ objectKey: attachments.objectKey })
    .from(workspaceMemberProfiles)
    .innerJoin(vaults, eq(vaults.id, workspaceMemberProfiles.workspaceId))
    .innerJoin(
      attachments,
      and(
        eq(attachments.id, workspaceMemberProfiles.avatarId),
        eq(attachments.vaultId, workspaceMemberProfiles.workspaceId),
      ),
    )
    .where(
      and(
        eq(workspaceMemberProfiles.workspaceId, workspaceId),
        eq(workspaceMemberProfiles.userId, targetUserId),
        eq(workspaceMemberProfiles.avatarId, avatarId),
        eq(workspaceMemberProfiles.keyVersion, vaults.keyVersion),
        eq(vaults.kind, "workspace"),
        eq(vaults.deleted, false),
        vaultAccessCondition(sql`${vaults.userId}`, workspaceId, actorId),
        vaultAccessCondition(sql`${vaults.userId}`, workspaceId, targetUserId),
        authorized,
      ),
    )
    .get();
}

export function workspaceProfileAvatarKeyRows(
  db: DrizzleD1Database,
  workspaceId: string,
  userId?: string,
) {
  return db
    .select({ id: attachments.id, objectKey: attachments.objectKey })
    .from(workspaceMemberProfiles)
    .innerJoin(
      attachments,
      and(
        eq(attachments.id, workspaceMemberProfiles.avatarId),
        eq(attachments.vaultId, workspaceMemberProfiles.workspaceId),
      ),
    )
    .where(
      and(
        eq(workspaceMemberProfiles.workspaceId, workspaceId),
        userId ? eq(workspaceMemberProfiles.userId, userId) : undefined,
      ),
    );
}
