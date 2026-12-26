import { inArray, sql, type SQL } from "drizzle-orm";
import { SESSION_IDLE, SESSION_LIFETIME } from "@veylo/auth";
import { PQ_REVIEW } from "@veylo/shared";
import { devices, sessions } from "./schema";

export type SessionKeys = Pick<typeof devices.$inferSelect, "signPublicKey" | "encryptPublicKey">;

// A device may migrate in place between proof verification and session creation or renewal.
export function sessionKeysCondition(keys: SessionKeys) {
  return sql`sign_public_key is ${keys.signPublicKey} and encrypt_public_key is ${keys.encryptPublicKey}`;
}

export function vaultAccessCondition(
  owner: SQL,
  vaultId: string | SQL,
  actor: string,
  write = false,
) {
  return sql`((${owner} = ${actor} or exists (select 1 from workspace_members m
    where m.workspace_id = ${vaultId} and m.user_id = ${actor}
    ${write ? sql`and m.role = 'editor'` : sql``}))
    ${write ? sql`and ${workspaceRotationReady(vaultId)}` : sql``})`;
}

export function workspaceRotationReady(vaultId: string | SQL) {
  return sql`not exists (select 1 from workspaces w
    where w.id = ${vaultId} and w.rotation_pending = 1)`;
}

function idsCondition(column: typeof sessions.id | typeof devices.id, ids: string[]) {
  // Keep the ID lists within D1's string and parameter limits.
  const idsPerParameter = 16_384;
  const selects = [];
  let offset = 0;
  do {
    const chunk = JSON.stringify(ids.slice(offset, offset + idsPerParameter));
    selects.push(sql`select value from json_each(${chunk})`);
    offset += idsPerParameter;
  } while (offset < ids.length);
  return inArray(column, sql`(${sql.join(selects, sql` union all `)})`);
}

export function sessionIdsCondition(ids: string[]) {
  return idsCondition(sessions.id, ids);
}

export function deviceIdsCondition(ids: string[]) {
  return idsCondition(devices.id, ids);
}

export const databaseNow = sql`cast(unixepoch('subsec') * 1000 as integer)`;

function deadline(absolute: SQL, activity: SQL, created: SQL) {
  // A previous Worker can still write seven-day rows between migration and deployment.
  return sql<number>`case when ${absolute} <= ${created} + ${SESSION_LIFETIME}
    then min(${absolute}, coalesce(${activity}, ${created}) + ${SESSION_IDLE}) else 0 end`;
}

export const sessionDeadline = deadline(
  sql`${sessions.expiresAt}`,
  sql`${sessions.lastActivityAt}`,
  sql`${sessions.createdAt}`,
);
// Check the build's suite at the D1 write boundary, including sockets opened before migration.
export function supportedDeviceSuite(userId: string | SQL) {
  const supported = PQ_REVIEW ? sql`in (1, 2)` : sql`= 1`;
  return sql`exists (select 1 from users suite_owner where suite_owner.id = ${userId}
    and suite_owner.min_device_suite ${supported})`;
}

export const liveSession = sql`${sessionDeadline} > ${databaseNow}
  and ${supportedDeviceSuite(sql`sessions.user_id`)}`;
// Correlated authorization subqueries consistently alias sessions as s.
export const liveSessionAlias = sql`${deadline(sql`s.expires_at`, sql`s.last_activity_at`, sql`s.created_at`)} > ${databaseNow}
  and ${supportedDeviceSuite(sql`s.user_id`)}`;

// Omitted only for trusted repository setup/maintenance; HTTP and WS bind their session hash.
export function sessionCondition(
  sessionId: string | undefined,
  userId: string | SQL,
  recentFor?: number,
) {
  if (sessionId === undefined) return sql`1`;
  return sql`exists (select 1 from sessions s inner join devices d on d.id = s.device_id
    where s.id = ${sessionId} and s.user_id = ${userId} and d.user_id = s.user_id
    and d.status = 'approved' and ${liveSessionAlias}
    ${recentFor === undefined ? sql`` : sql`and s.reauth_at > ${databaseNow} - ${recentFor}`})`;
}
