import { HTTPException } from "hono/http-exception";
import { tokenHash } from "@veylo/auth";
import { type AuthFailureScope } from "@veylo/db";
import { type Ctx, accounts } from "../context";

export const AUTH_FAILURE_WINDOW_MS = 15 * 60 * 1000;

export const AUTH_FAILURE_LIMITS: Record<AuthFailureScope, number> = {
  reauth_passkey: 10,
  reauth_account: 20,
  device_recover: 10,
  recovery_key_register: 10,
};

export interface AuthAttemptTarget {
  keyHash: string;
  userId: string;
  scope: AuthFailureScope;
}

export function authFailureKey(scope: AuthFailureScope, userId: string, subjectId?: string) {
  return tokenHash(subjectId ? `${scope}:${userId}:${subjectId}` : `${scope}:${userId}`);
}

export async function assertAuthNotThrottled(c: Ctx, keyHashes: string[]) {
  let blocked;
  try {
    blocked = await accounts(c).hasBlockedAuthFailure(keyHashes);
  } catch {
    throw new HTTPException(503, { message: "RATE_LIMITER_UNAVAILABLE" });
  }
  if (blocked) throw new HTTPException(429, { message: "RATE_LIMITED" });
}

export async function reserveAuthAttempts(c: Ctx, attempts: AuthAttemptTarget[]) {
  await assertAuthNotThrottled(
    c,
    attempts.map((attempt) => attempt.keyHash),
  );
  for (const attempt of attempts) {
    let allowed;
    try {
      allowed = await accounts(c).reserveAuthFailure({
        keyHash: attempt.keyHash,
        userId: attempt.userId,
        scope: attempt.scope,
        limit: AUTH_FAILURE_LIMITS[attempt.scope],
        windowMs: AUTH_FAILURE_WINDOW_MS,
      });
    } catch {
      throw new HTTPException(503, { message: "RATE_LIMITER_UNAVAILABLE" });
    }
    if (!allowed) throw new HTTPException(429, { message: "RATE_LIMITED" });
  }
}

export async function resetAuthFailures(c: Ctx, keyHashes: string[]) {
  try {
    await accounts(c).clearAuthFailures(keyHashes);
  } catch {
    throw new HTTPException(503, { message: "RATE_LIMITER_UNAVAILABLE" });
  }
}
