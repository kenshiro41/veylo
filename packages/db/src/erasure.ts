import type { D1Database } from "@cloudflare/workers-types";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as v from "valibot";
import { REAUTH_LIFETIME } from "@veylo/auth";
import { databaseNow, sessionCondition } from "./authorization";
import { erasures } from "./schema";

const repo = (db: D1Database) => drizzle(db, { casing: "snake_case" });

function eligibility(user: string) {
  const owned = sql`select id from workspaces where owner_id=${user}`;
  return sql`not exists(select 1 from workspace_members where (user_id=${user} and workspace_id not in (${owned})) or (user_id<>${user} and workspace_id in (${owned})))
    and not exists(select 1 from workspace_invitations where workspace_id in (${owned}) and expires_at > ${databaseNow})
    and not exists(select 1 from workspace_key_grants where target_user_id=${user} and workspace_id not in (${owned}))
    and not exists(select 1 from vaults v left join workspaces w on w.id=v.id
      where (v.user_id=${user} and (v.kind='workspace' or w.id is not null) and w.owner_id is not ${user})
      or (w.owner_id=${user} and v.user_id<>${user}))`;
}

function snapshot(user: string) {
  return sql`(select json_group_array(json_array(id,key_version,deleted,shared)) from
    (select v.id,v.key_version,v.deleted,w.id is not null as shared from vaults v
      left join workspaces w on w.id=v.id where v.user_id=${user} order by v.id))`;
}
function targets(user: string) {
  return sql`(select json_group_array(id) from (select id from workspaces where owner_id=${user} order by id))`;
}

export async function prepareErasure(db: D1Database, sessionId: string, userId: string) {
  const requestId = crypto.randomUUID();
  const row = await repo(db).get<{ ids: string } | undefined>(sql`insert into erasures
 (user_id,request_id,session_id,device_id,management_id,snapshot,expires_at,phase)
 select s.user_id,${requestId},s.id,s.device_id,s.management_id,${snapshot(userId)},${databaseNow}+${REAUTH_LIFETIME},'prepared'
 from sessions s where s.id=${sessionId} and s.user_id=${userId} and ${sessionCondition(sessionId, userId)} and ${eligibility(userId)}
 on conflict(user_id) do update set request_id=excluded.request_id,session_id=excluded.session_id,
 device_id=excluded.device_id,management_id=excluded.management_id,snapshot=excluded.snapshot,
 expires_at=excluded.expires_at,phase='prepared' where phase in ('prepared','authorized')
 returning ${targets(userId)} as ids`);
  if (!row) return null;
  return { requestId, workspaceIds: v.parse(v.array(v.string()), JSON.parse(row.ids)) };
}

type Request = { userId: string; requestId: string };
type AuthorizedRequest = Request & { sessionId: string };

function authorizedRequest({ userId, requestId, sessionId }: AuthorizedRequest) {
  return sql`user_id=${userId} and request_id=${requestId} and session_id=${sessionId} and phase='authorized'`;
}

export async function isErasureAuthorized(db: D1Database, input: AuthorizedRequest) {
  return !!(await repo(db)
    .select({ id: erasures.requestId })
    .from(erasures)
    .where(authorizedRequest(input))
    .get());
}

// Fence a delayed commit. A read alone cannot prove that the write won't still arrive.
export async function cancelAuthorizedErasure(db: D1Database, input: AuthorizedRequest) {
  const rows = await repo(db)
    .delete(erasures)
    .where(authorizedRequest(input))
    .returning({ id: erasures.requestId });
  return rows.length === 1;
}

export async function commitErasure(
  db: D1Database,
  input: AuthorizedRequest & { workspaceIds: string[]; secretHash: string },
) {
  const { userId, sessionId, workspaceIds, secretHash } = input;
  const result = await repo(db)
    .update(erasures)
    .set({
      phase: "pending",
      secretHash,
      sessionId: null,
      managementId: null,
      deviceId: null,
      snapshot: null,
    })
    .where(sql`${authorizedRequest(input)} and expires_at>${databaseNow} and ${sessionCondition(sessionId, userId, REAUTH_LIFETIME)}
 and snapshot=${snapshot(userId)} and ${targets(userId)}=${JSON.stringify(workspaceIds)} and ${eligibility(userId)}`)
    .returning({ id: erasures.requestId });
  return result.length === 1;
}

export async function erasureStatus(db: D1Database, requestId: string, secretHash: string) {
  const row = await repo(db)
    .select({ phase: erasures.phase })
    .from(erasures)
    .where(sql`request_id=${requestId} and secret_hash=${secretHash}`)
    .get();
  return row?.phase === "complete" || row?.phase === "pending" ? row.phase : null;
}
