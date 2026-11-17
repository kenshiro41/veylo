import { sql, type SQL } from "drizzle-orm";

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
