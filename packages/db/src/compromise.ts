import { and, eq, ne, sql, type SQL } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { CompromiseStatus } from "@veylo/shared";
import {
  compromiseTargets as targets,
  users,
  vaults,
  workspaceMembers,
  workspaces,
} from "./schema";

const recoveryVersion = sql<number>`coalesce(json_extract(users.bundle, '$.passkeyAccess.recoveryVersion'), 1)`;

// The empty scope is reserved for the account. An upsert retains departed workspaces
// for which the owner has not yet confirmed a new distribution.
export function recordCompromise(db: DrizzleD1Database, userId: string, guard: SQL) {
  return db
    .insert(targets)
    .select(sql`
      select users.id, '', 1, ${recoveryVersion} + 1
        from users where users.id = ${userId} and ${guard}
      union all
      select m.user_id, v.id, (v.user_id = m.user_id), v.key_version + 1
        from workspace_members m inner join vaults v on v.id = m.workspace_id
        where m.user_id = ${userId} and v.kind = 'workspace' and v.deleted = 0 and ${guard}
    `)
    .onConflictDoUpdate({
      target: [targets.userId, targets.scopeId],
      set: { requiredVersion: sql`excluded.required_version`, owner: sql`excluded.owner` },
    });
}

const personalComplete = sql`
  ${recoveryVersion} >= ${targets.requiredVersion}
  and not exists (
    select 1 from devices d where d.user_id = users.id and d.status = 'approved'
    and not exists (
      select 1 from device_key_grants g where g.target_device_id = d.id
        and g.user_id = d.user_id and g.access_key_version = users.access_key_version
    )
  )
`.mapWith(Boolean);

// Both directions matter. A revoked recipient disappears from the grants but
// could still possess the key named by the signed distribution checkpoint.
const workspaceComplete = sql`
  vaults.id is not null and workspaces.last_rotation_checkpoint is not null
  and vaults.key_version >= ${targets.requiredVersion}
  and workspaces.rotation_pending = 0
  and json_extract(workspaces.last_rotation_checkpoint, '$.keyVersion') = vaults.key_version
  and json_array_length(workspaces.last_rotation_checkpoint, '$.recipients') =
    (select count(*) from workspace_key_grants g where g.workspace_id = vaults.id)
  and not exists (
    select 1 from workspace_members m
    left join devices d on d.user_id = m.user_id and d.status = 'approved'
    where m.workspace_id = vaults.id and not exists (
      select 1 from workspace_key_grants g where g.workspace_id = vaults.id
        and g.membership_id = m.id and g.target_user_id = m.user_id
        and g.target_device_id = d.id and g.target_key_fingerprint = d.key_fingerprint
        and g.key_version = vaults.key_version
        and exists (
          select 1 from json_each(workspaces.last_rotation_checkpoint, '$.recipients') r
          where json_extract(r.value, '$.membershipId') = m.id
            and json_extract(r.value, '$.userId') = m.user_id
            and json_extract(r.value, '$.deviceId') = d.id
            and json_extract(r.value, '$.keyFingerprint') = d.key_fingerprint
        )
    )
  )
`.mapWith(Boolean);

export async function readCompromise(
  db: DrizzleD1Database,
  userId: string,
  authorized: SQL,
): Promise<CompromiseStatus> {
  const scope = and(eq(targets.userId, userId), authorized);
  const [personal, shared] = await db.batch([
    db
      .select({
        userId: users.id,
        recoveryVersion,
        requiredRecoveryVersion: targets.requiredVersion,
        personalComplete,
      })
      .from(targets)
      .innerJoin(users, eq(targets.userId, users.id))
      .where(and(scope, eq(targets.scopeId, ""))),
    db
      .select({
        id: targets.scopeId,
        owner: targets.owner,
        requiredKeyVersion: targets.requiredVersion,
        keyVersion: vaults.keyVersion,
        complete: workspaceComplete,
      })
      .from(targets)
      .leftJoin(
        workspaceMembers,
        and(eq(workspaceMembers.workspaceId, targets.scopeId), eq(workspaceMembers.userId, userId)),
      )
      .leftJoin(vaults, and(eq(vaults.id, workspaceMembers.workspaceId), eq(vaults.deleted, false)))
      .leftJoin(workspaces, eq(workspaces.id, vaults.id))
      .where(and(scope, ne(targets.scopeId, "")))
      .orderBy(targets.scopeId),
  ]);
  const account = personal.at(0);
  if (!account) return null;
  return {
    ...account,
    workspaces: shared.map((row) => ({
      ...row,
      complete: account.personalComplete && row.complete,
    })),
  };
}
