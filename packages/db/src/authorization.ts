import { inArray, sql, type SQL } from "drizzle-orm";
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

// Omitted only for trusted repository setup/maintenance; HTTP and WS bind their session hash.
export function sessionCondition(
  sessionId: string | undefined,
  userId: string | SQL,
  recentFor?: number,
) {
  if (sessionId === undefined) return sql`1`;
  const now = sql`cast(unixepoch('subsec') * 1000 as integer)`;
  return sql`exists (select 1 from sessions s inner join devices d on d.id = s.device_id
    where s.id = ${sessionId} and s.user_id = ${userId} and d.user_id = s.user_id
    and d.status = 'approved' and s.expires_at > ${now}
    ${recentFor === undefined ? sql`` : sql`and s.reauth_at >= ${now} - ${recentFor}`})`;
}
