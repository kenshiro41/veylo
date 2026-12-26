import { and, gt, inArray, lte, sql } from "drizzle-orm";
import { type DrizzleD1Database } from "drizzle-orm/d1";
import { authFailureLimits } from "./schema";

export type AuthFailureScope = typeof authFailureLimits.$inferSelect.scope;

export interface AuthFailureReserveInput {
  keyHash: string;
  userId: string;
  scope: AuthFailureScope;
  limit: number;
  windowMs: number;
  now?: number;
}

export async function hasBlockedAuthFailure(
  db: DrizzleD1Database,
  keyHashes: string[],
  now = Date.now(),
): Promise<boolean> {
  if (keyHashes.length === 0) return false;
  const row = await db
    .select({ keyHash: authFailureLimits.keyHash })
    .from(authFailureLimits)
    .where(
      and(inArray(authFailureLimits.keyHash, keyHashes), gt(authFailureLimits.blockedUntil, now)),
    )
    .limit(1)
    .get();
  return row !== undefined;
}

export async function reserveAuthFailureAttempt(
  db: DrizzleD1Database,
  input: AuthFailureReserveInput,
): Promise<boolean> {
  const now = input.now ?? Date.now();
  const nextWindow = now + input.windowMs;
  const initialBlocked = 1 >= input.limit ? nextWindow : 0;
  const rows = await db
    .insert(authFailureLimits)
    .values({
      keyHash: input.keyHash,
      userId: input.userId,
      scope: input.scope,
      failures: 1,
      windowEndsAt: nextWindow,
      blockedUntil: initialBlocked,
    })
    .onConflictDoUpdate({
      target: authFailureLimits.keyHash,
      set: {
        failures: sql<number>`case when ${authFailureLimits.windowEndsAt} <= ${now} then 1 else ${authFailureLimits.failures} + 1 end`,
        windowEndsAt: sql<number>`case when ${authFailureLimits.windowEndsAt} <= ${now} then ${nextWindow} when ${authFailureLimits.failures} + 1 >= ${input.limit} then ${nextWindow} else ${authFailureLimits.windowEndsAt} end`,
        blockedUntil: sql<number>`case when ${authFailureLimits.windowEndsAt} <= ${now} then ${initialBlocked} when ${authFailureLimits.failures} + 1 >= ${input.limit} then ${nextWindow} else 0 end`,
      },
      setWhere: lte(authFailureLimits.blockedUntil, now),
    })
    .returning({ keyHash: authFailureLimits.keyHash })
    .all();
  return rows.length === 1;
}

export async function clearAuthFailures(db: DrizzleD1Database, keyHashes: string[]): Promise<void> {
  if (keyHashes.length === 0) return;
  await db.delete(authFailureLimits).where(inArray(authFailureLimits.keyHash, keyHashes)).run();
}
