import { sql, type SQL } from "drizzle-orm";
import { type RotateWorkspaceMembersInput } from "./workspace-grants";
import { workspaceHistoryMatches } from "./workspace-key-history";

function rotationMembersCovered(
  ownerId: string,
  workspaceId: string,
  removedJson: string,
  input: RotateWorkspaceMembersInput,
) {
  const membersJson = JSON.stringify(input.checkpoint.members);
  const joiningId = input.checkpoint.admission?.recipient.membershipId ?? null;
  return sql`not exists (
    select 1 from workspace_members m
    where m.workspace_id = ${workspaceId}
      and not exists (select 1 from json_each(${removedJson}) r where r.value = m.id)
      and not exists (select 1 from json_each(${membersJson}) cm
        where json_extract(cm.value, '$.membershipId') = m.id
          and json_extract(cm.value, '$.userId') = m.user_id
          and (m.user_id <> ${ownerId} or json_extract(cm.value, '$.role') = m.role)
          and m.role = (
            select case when w.last_rotation_checkpoint is null
              then json_extract(cm.value, '$.role')
              else (select json_extract(pm.value, '$.role')
                from json_each(w.last_rotation_checkpoint, '$.members') pm
                where json_extract(pm.value, '$.membershipId') = m.id
                  and json_extract(pm.value, '$.userId') = m.user_id)
              end
            from workspaces w where w.id = m.workspace_id
          ))
  ) and not exists (
    select 1 from json_each(${membersJson}) cm
    where json_extract(cm.value, '$.membershipId') is not ${joiningId} and not exists (
      select 1 from workspace_members m
      where m.workspace_id = ${workspaceId}
        and m.id = json_extract(cm.value, '$.membershipId')
        and m.user_id = json_extract(cm.value, '$.userId')
        and not exists (select 1 from json_each(${removedJson}) r where r.value = m.id)
    )
  )`;
}

export function buildRotationConditions(
  ownerId: string,
  workspaceId: string,
  input: RotateWorkspaceMembersInput,
  authorized: SQL,
) {
  const removedJson = JSON.stringify(input.removedMembershipIds);
  const membersJson = JSON.stringify(input.checkpoint.members);
  const grantsJson = JSON.stringify(input.grants);
  const ownsVault = sql`id = ${workspaceId} and user_id = ${ownerId} and kind = 'workspace'
    and deleted = 0 and key_version = ${input.baseVersion}
    and ${authorized}
    and ${workspaceHistoryMatches(workspaceId, input.baseVersion, input.history.previous?.digest)}
    and exists (select 1 from workspaces w where w.id = ${workspaceId}
      and w.owner_id = ${ownerId} and w.metadata is ${input.baseMetadata && JSON.stringify(input.baseMetadata)}
      and json_extract(w.last_rotation_checkpoint, '$.rotationId') is not ${input.rotationId}
      and (
        (w.last_rotation_checkpoint is null and ${input.checkpoint.previousCheckpointDigest ?? null} is null)
        or exists (select 1 from workspace_rotation_checkpoints cp
          where cp.workspace_id = w.id and cp.key_version = ${input.baseVersion}
            and cp.digest = ${input.checkpoint.previousCheckpointDigest ?? null})
      ))`;
  const noOwnerRemoval = sql`not exists (
    select 1 from json_each(${removedJson}) r
    where not exists (select 1 from workspace_members m
      where m.workspace_id = ${workspaceId} and m.user_id <> ${ownerId} and m.id = r.value)
    and not (
      not exists (select 1 from workspace_members m where m.id = r.value)
      and exists (select 1 from workspaces w, json_each(w.last_rotation_checkpoint, '$.members') cm
        where w.id = ${workspaceId} and w.rotation_pending = 1
          and json_extract(cm.value, '$.membershipId') = r.value
          and json_extract(cm.value, '$.userId') <> ${ownerId})
    )
  )`;
  const membersCovered = admissionCovered(ownerId, workspaceId, removedJson, input);
  const grantsCovered = sql`not exists (
    select 1 from json_each(${grantsJson}) g
    where not exists (
      select 1 from json_each(${membersJson}) cm
      inner join devices d on d.user_id = json_extract(cm.value, '$.userId')
      where json_extract(cm.value, '$.membershipId') = json_extract(g.value, '$.membershipId')
        and json_extract(cm.value, '$.userId') = json_extract(g.value, '$.targetUserId')
        and d.id = json_extract(g.value, '$.targetDeviceId')
        and d.status = 'approved'
        and d.key_fingerprint = json_extract(g.value, '$.targetKeyFingerprint')
    )
  ) and not exists (
    select 1 from json_each(${membersJson}) cm
    inner join devices d on d.user_id = json_extract(cm.value, '$.userId')
    where d.status = 'approved'
      and not exists (
        select 1 from json_each(${grantsJson}) g
        where json_extract(g.value, '$.membershipId') = json_extract(cm.value, '$.membershipId')
          and json_extract(g.value, '$.targetDeviceId') = d.id
      )
  ) and not exists (
    select 1 from json_each(${membersJson}) cm
    where not exists (select 1 from json_each(${grantsJson}) g
      where json_extract(g.value, '$.membershipId') = json_extract(cm.value, '$.membershipId'))
  )`;
  return { removedJson, grantsJson, ownsVault, noOwnerRemoval, membersCovered, grantsCovered };
}

function admissionCovered(
  ownerId: string,
  workspaceId: string,
  removedJson: string,
  input: RotateWorkspaceMembersInput,
) {
  const admission = input.checkpoint.admission;
  const joining = admission?.recipient;
  const covered = rotationMembersCovered(ownerId, workspaceId, removedJson, input);
  return admission && joining
    ? sql`${covered}
    and ${admission.offer.expiresAt} > cast((julianday('now') - 2440587.5) * 86400000 as integer)
    and exists (select 1 from workspaces w where w.id = ${workspaceId}
      and w.rotation_pending = 0 and w.last_rotation_checkpoint is not null)
    and not exists (select 1 from workspace_members m where m.id = ${joining.membershipId}
      or (m.workspace_id = ${workspaceId} and m.user_id = ${joining.userId}))
    and not exists (select 1 from workspace_rotation_checkpoints cp, json_each(cp.checkpoint,'$.members') m
      where cp.workspace_id = ${workspaceId} and json_extract(m.value,'$.membershipId') = ${joining.membershipId})
    and not exists (select 1 from workspace_rotation_checkpoints cp, json_each(cp.checkpoint,'$.removedMembershipIds') r
      where cp.workspace_id = ${workspaceId} and r.value = ${joining.membershipId})`
    : covered;
}
