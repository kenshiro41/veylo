import { type SQL, and, eq, sql } from "drizzle-orm";
import { type DrizzleD1Database } from "drizzle-orm/d1";
import * as v from "valibot";
import { requireValue, type Workspace, type WorkspaceAccess } from "@veylo/shared";
import {
  KEY_HISTORY_PAGE_SIZE,
  MAX_LEGACY_KEYS,
  keyHistorySegmentSchema,
} from "@veylo/shared/key-history";
import { databaseNow, workspaceRotationReady } from "./authorization";
import {
  keyHistorySegments,
  vaults,
  workspaceInvitations,
  workspaceKeyGrants,
  workspaceMembers,
  workspaces,
} from "./schema";
import { deleteRemovedWorkspaceProfiles } from "./workspace-profiles";
export const currentWorkspaceHistory = and(
  eq(keyHistorySegments.vaultId, vaults.id),
  eq(keyHistorySegments.keyVersion, vaults.keyVersion),
);

export type InvitationHistoryRequest = {
  id: string;
  hash: string;
  keyVersion: number;
  atOrBelow: number;
};

export function workspaceHistoryScope(userId: string, workspaceId: string, authorized: SQL) {
  return sql`${keyHistorySegments.vaultId} = ${workspaceId} and ${authorized}
    and exists (select 1 from vaults w inner join workspace_members m on m.workspace_id = w.id
      where w.id = ${workspaceId} and w.kind = 'workspace' and w.deleted = 0
        and m.user_id = ${userId} and ${keyHistorySegments.keyVersion} <= w.key_version)`;
}

export function invitationHistoryScope(
  { id, hash, keyVersion }: InvitationHistoryRequest,
  authorized: SQL,
) {
  // Every generation advance atomically removes prior invitations. The previewed generation fences pagination.
  return sql`${authorized} and ${keyHistorySegments.keyVersion} <= ${keyVersion}
    and ${keyHistorySegments.vaultId} = (
      select i.workspace_id from workspace_invitations i inner join vaults w on w.id = i.workspace_id
      where i.id = ${id} and i.token_hash = ${hash} and i.expires_at > ${databaseNow}
        and w.kind = 'workspace' and w.deleted = 0 and w.key_version = ${keyVersion}
        and ${workspaceRotationReady(sql`w.id`)})`;
}

function rotationSegment(workspace: Workspace, keyVersion: number) {
  if (!workspace.history) return keyVersion <= MAX_LEGACY_KEYS ? undefined : false;
  const parsed = v.safeParse(keyHistorySegmentSchema, workspace.history);
  if (!parsed.success) return false;
  const { output } = parsed;
  if (
    output.kind !== "workspace" ||
    output.vaultId !== workspace.id ||
    output.head.keyVersion !== keyVersion
  ) {
    return false;
  }
  return output;
}

export async function keyHistoryPage(db: DrizzleD1Database, atOrBelow: number, scope: SQL) {
  const rows = await db
    .select({ segment: keyHistorySegments.segment })
    .from(keyHistorySegments)
    .where(and(scope, sql`${keyHistorySegments.keyVersion} <= ${atOrBelow}`))
    .orderBy(sql`${keyHistorySegments.keyVersion} desc`)
    .limit(KEY_HISTORY_PAGE_SIZE);
  return rows.map(({ segment }) => segment);
}

export function workspaceHistoryMatches(
  workspaceId: string | SQL,
  keyVersion: number,
  digest?: string,
) {
  const row = sql`exists (select 1 from key_history_segments
    where vault_id = ${workspaceId} and key_version = ${keyVersion}
    ${digest === undefined ? sql`` : sql`and json_extract(segment, '$.head.digest') = ${digest}`})`;
  return digest === undefined ? sql`not ${row}` : row;
}

export function currentWorkspaceWrappingKey(
  userId: string,
  { vaultId, keyVersion }: WorkspaceAccess,
) {
  return sql`exists (select 1 from vaults where id = ${vaultId} and user_id = ${userId}
    and kind = 'notes' and deleted = 0 and key_version = ${keyVersion})`;
}

export async function stopWorkspaceSharing(
  db: DrizzleD1Database,
  workspace: Workspace,
  { userId, baseVersion, authorized }: { userId: string; baseVersion: number; authorized: SQL },
) {
  const keyVersion = baseVersion + 1;
  if (baseVersion < 1 || !Number.isSafeInteger(keyVersion)) return false;
  const segment = rotationSegment(workspace, keyVersion);
  if (segment === false) return false;
  const memberId = crypto.randomUUID();
  const wrappingKey = requireValue(workspace.access);
  const access = JSON.stringify(wrappingKey);
  const ownsCurrent = sql`exists (select 1 from vaults where id = ${workspace.id}
    and user_id = ${userId} and kind = 'workspace' and deleted = 0
    and key_version = ${baseVersion} and not exists (select 1 from workspaces w where w.id = ${workspace.id} and (w.last_rotation_checkpoint is not null or (w.rotation_pending=1 and exists (
      select 1 from users u where u.id=w.owner_id and u.min_device_suite=2)))) and exists (select 1 from workspace_members
      where workspace_id = ${workspace.id} and user_id = ${userId}))`;
  const metadata = workspace.metadata && JSON.stringify(workspace.metadata);
  const metadataMatches = sql`exists (select 1 from workspaces where id = ${workspace.id}
    and metadata is ${metadata})`; // A fresh owner membership ID prevents identical retries from repeating cleanup after a failed CAS.
  const ownsNext = sql`exists (select 1 from workspace_members m inner join vaults v
    on v.id = m.workspace_id where m.workspace_id = ${workspace.id}
    and m.id = ${memberId} and m.user_id = ${userId} and m.access = ${access}
    and v.user_id = ${userId} and v.key_version = ${keyVersion}) and ${metadataMatches}`;
  const changedOwner = sql`exists (select 1 from workspace_members where workspace_id = ${workspace.id}
    and id = ${memberId} and user_id = ${userId} and access = ${access})`;
  const result = await db.batch([
    db
      .update(workspaceMembers)
      .set({ id: memberId, access: wrappingKey })
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspace.id),
          eq(workspaceMembers.userId, userId),
          ownsCurrent,
          currentWorkspaceWrappingKey(userId, wrappingKey),
          authorized,
          workspaceHistoryMatches(workspace.id, baseVersion, segment?.previous?.digest),
        ),
      ),
    db
      .update(workspaces)
      .set({ metadata: workspace.metadata, rotationPending: false })
      .where(and(eq(workspaces.id, workspace.id), changedOwner)),
    db
      .update(vaults)
      .set({ keyVersion, updatedAt: Date.now() })
      .where(and(eq(vaults.id, workspace.id), ownsCurrent, changedOwner)),
    ...(segment
      ? [
          db.insert(keyHistorySegments).select(sql`select
          ${workspace.id}, ${keyVersion}, ${JSON.stringify(segment)} where ${ownsNext}`),
        ]
      : []),
    db
      .delete(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspace.id),
          sql`${workspaceMembers.userId} <> ${userId}`,
          ownsNext,
        ),
      ),
    deleteRemovedWorkspaceProfiles(db, workspace.id, ownsNext),
    db
      .delete(workspaceInvitations)
      .where(and(eq(workspaceInvitations.workspaceId, workspace.id), ownsNext)),
    db
      .delete(workspaceKeyGrants)
      .where(and(eq(workspaceKeyGrants.workspaceId, workspace.id), ownsNext)),
  ]);
  return result[0].meta.changes === 1;
}
