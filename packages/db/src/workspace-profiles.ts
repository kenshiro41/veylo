import { type SQL, and, eq, sql } from "drizzle-orm";
import { type DrizzleD1Database } from "drizzle-orm/d1";
import { type Envelope } from "@veylo/shared";
import { vaultAccessCondition } from "./authorization";
import { attachments, vaults, workspaceMemberProfiles, workspaces } from "./schema";
import { chargeWrite, handleBudgetError, writeCost } from "./write-budget";

export {
  listSharedWorkspacesWithProfiles,
  listWorkspaceMembersWithProfiles,
  workspaceMemberAvatarAttachmentRow,
  workspaceProfileAvatarKeyRows,
} from "./workspace-profile-queries";

export function deleteRemovedWorkspaceProfiles(
  db: DrizzleD1Database,
  workspaceId: string,
  condition: SQL,
) {
  return db.delete(workspaceMemberProfiles).where(
    and(
      eq(workspaceMemberProfiles.workspaceId, workspaceId),
      condition,
      sql`not exists (select 1 from workspace_members m
        where m.workspace_id = ${workspaceId} and m.user_id = ${workspaceMemberProfiles.userId})`,
    ),
  );
}

export type UpsertWorkspaceProfileInput = {
  keyVersion: number;
  baseRevision: number;
  revision: number;
  ciphertext: Envelope;
  avatar?: { id: string; ownerId: string; objectKey: string; bytes: number } | null;
  bytes: number;
};

export type UpsertWorkspaceProfileResult =
  | { ok: true; revision: number; updatedAt: number; previousObjectKey?: string }
  | { ok: false; reason: "forbidden" | "rotation_pending" | "key_mismatch" }
  | { ok: false; reason: "conflict"; revision: number; keyVersion: number };

function buildProfileWriteStatement(
  db: DrizzleD1Database,
  params: {
    userId: string;
    workspaceId: string;
    authorized: SQL;
    validWorkspace: SQL;
    nextAvatarId: string | null;
    updatedAt: number;
    input: UpsertWorkspaceProfileInput;
  },
) {
  const { userId, workspaceId, authorized, validWorkspace, nextAvatarId, updatedAt, input } =
    params;
  if (input.baseRevision === 0) {
    return db
      .insert(workspaceMemberProfiles)
      .select(sql`select ${workspaceId}, ${userId}, ${input.keyVersion}, ${input.revision},
        ${JSON.stringify(input.ciphertext)}, ${nextAvatarId}, ${updatedAt}
        where ${authorized} and ${validWorkspace}
        and not exists (select 1 from workspace_member_profiles p
          where p.workspace_id = ${workspaceId} and p.user_id = ${userId})`)
      .onConflictDoNothing();
  }
  return db
    .update(workspaceMemberProfiles)
    .set({
      keyVersion: input.keyVersion,
      revision: input.revision,
      ciphertext: input.ciphertext,
      avatarId: nextAvatarId,
      updatedAt,
    })
    .where(
      and(
        eq(workspaceMemberProfiles.workspaceId, workspaceId),
        eq(workspaceMemberProfiles.userId, userId),
        eq(workspaceMemberProfiles.revision, input.baseRevision),
        authorized,
        validWorkspace,
      ),
    );
}

function deletePreviousProfileAttachment(
  db: DrizzleD1Database,
  params: { workspaceId: string; userId: string; previousAvatarId: string; revision: number },
) {
  return db.delete(attachments).where(
    and(
      eq(attachments.id, params.previousAvatarId),
      eq(attachments.vaultId, params.workspaceId),
      sql`exists (select 1 from workspace_member_profiles p
        where p.workspace_id = ${params.workspaceId} and p.user_id = ${params.userId}
          and p.revision = ${params.revision}
          and p.avatar_id is not ${params.previousAvatarId})`,
    ),
  );
}

async function diagnoseProfileFailure(
  db: DrizzleD1Database,
  userId: string,
  workspaceId: string,
  input: Pick<UpsertWorkspaceProfileInput, "keyVersion" | "baseRevision">,
): Promise<Exclude<UpsertWorkspaceProfileResult, { ok: true }>> {
  const currentVault = await db
    .select({
      keyVersion: vaults.keyVersion,
      deleted: vaults.deleted,
      kind: vaults.kind,
      rotationPending: workspaces.rotationPending,
    })
    .from(vaults)
    .innerJoin(workspaces, eq(workspaces.id, vaults.id))
    .where(
      and(
        eq(vaults.id, workspaceId),
        vaultAccessCondition(sql`${vaults.userId}`, workspaceId, userId),
      ),
    )
    .get();
  if (!currentVault || currentVault.deleted || currentVault.kind !== "workspace") {
    return { ok: false, reason: "forbidden" };
  }
  if (currentVault.rotationPending) return { ok: false, reason: "rotation_pending" };
  if (currentVault.keyVersion !== input.keyVersion) return { ok: false, reason: "key_mismatch" };
  const currentProfile = await db
    .select({
      revision: workspaceMemberProfiles.revision,
      keyVersion: workspaceMemberProfiles.keyVersion,
    })
    .from(workspaceMemberProfiles)
    .where(
      and(
        eq(workspaceMemberProfiles.workspaceId, workspaceId),
        eq(workspaceMemberProfiles.userId, userId),
      ),
    )
    .get();
  if (currentProfile && currentProfile.revision !== input.baseRevision) {
    return {
      ok: false,
      reason: "conflict",
      revision: currentProfile.revision,
      keyVersion: currentProfile.keyVersion,
    };
  }
  return { ok: false, reason: "forbidden" };
}

export async function upsertWorkspaceMemberProfileRow(
  db: DrizzleD1Database,
  params: {
    userId: string;
    workspaceId: string;
    authorized: SQL;
    assertAuthorized: () => Promise<void>;
    input: UpsertWorkspaceProfileInput;
  },
): Promise<UpsertWorkspaceProfileResult> {
  const { userId, workspaceId, authorized, assertAuthorized, input } = params;
  const existing = await db
    .select({ avatarId: workspaceMemberProfiles.avatarId, objectKey: attachments.objectKey })
    .from(workspaceMemberProfiles)
    .leftJoin(attachments, eq(attachments.id, workspaceMemberProfiles.avatarId))
    .where(
      and(
        eq(workspaceMemberProfiles.workspaceId, workspaceId),
        eq(workspaceMemberProfiles.userId, userId),
      ),
    )
    .get();
  const updatedAt = Date.now();
  const nextAvatarId = input.avatar?.id ?? null;
  const validWorkspace = sql`exists (select 1 from vaults v inner join workspaces w on w.id = v.id
    where v.id = ${workspaceId} and v.kind = 'workspace' and v.deleted = 0
    and v.key_version = ${input.keyVersion} and w.rotation_pending = 0
    and ${vaultAccessCondition(sql`v.user_id`, sql`v.id`, userId, false)})`;
  const [stored] = await db
    .batch([
      buildProfileWriteStatement(db, {
        userId,
        workspaceId,
        authorized,
        validWorkspace,
        nextAvatarId,
        updatedAt,
        input,
      }),
      ...(input.avatar
        ? [
            db
              .insert(attachments)
              .select(sql`select ${input.avatar.id}, ${input.avatar.ownerId}, ${workspaceId},
                ${input.avatar.objectKey}, ${updatedAt} where changes() = 1`)
              .onConflictDoNothing(),
          ]
        : []),
      chargeWrite(
        db,
        writeCost(
          input.avatar ? "file" : "event",
          userId,
          workspaceId,
          input.avatar ? input.avatar.bytes : input.bytes,
        ),
      ),
      ...(existing?.avatarId && existing.avatarId !== nextAvatarId
        ? [
            deletePreviousProfileAttachment(db, {
              workspaceId,
              userId,
              previousAvatarId: existing.avatarId,
              revision: input.revision,
            }),
          ]
        : []),
    ])
    .catch(handleBudgetError);
  if (stored.meta.changes !== 1) {
    await assertAuthorized();
    return diagnoseProfileFailure(db, userId, workspaceId, input);
  }
  const previousObjectKey =
    existing?.avatarId && existing.avatarId !== nextAvatarId
      ? (existing.objectKey ?? undefined)
      : undefined;
  return { ok: true, revision: input.revision, updatedAt, previousObjectKey };
}

export async function removeOrphanedProfileAttachmentRows(
  db: DrizzleD1Database,
  workspaceId: string,
  attachmentIds: string[],
) {
  if (!attachmentIds.length) return;
  await db.delete(attachments).where(
    and(
      sql`${attachments.id} in (select value from json_each(${JSON.stringify(attachmentIds)}))`,
      eq(attachments.vaultId, workspaceId),
      sql`not exists (select 1 from workspace_member_profiles p
        where p.workspace_id = ${workspaceId} and p.avatar_id = ${attachments.id})`,
    ),
  );
}
