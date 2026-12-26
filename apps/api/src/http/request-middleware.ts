import { type Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { PQ_REVIEW, PQ_SUITE } from "@veylo/shared";
import { type Ctx, assertRequestOrigin } from "../context";
import { correlationId } from "../observability/log-failure";

function isAuthRateLimitedPath(path: string) {
  // Registration pages share the API limit; each append is also bounded by its live challenge.
  return (
    (path.startsWith("/api/auth/") && path !== "/api/auth/register/history") ||
    path === "/api/turnstile/verify" ||
    path.startsWith("/api/devices/recover/") ||
    path.startsWith("/api/account/recovery-key/")
  );
}

export async function checkEdgeLimit(
  limiter: { limit(options: { key: string }): Promise<{ success: boolean }> },
  key: string,
) {
  let result;
  try {
    result = await limiter.limit({ key });
  } catch {
    throw new HTTPException(503, { message: "RATE_LIMITER_UNAVAILABLE" });
  }
  if (!result.success) throw new HTTPException(429, { message: "RATE_LIMITED" });
}

export async function requestMiddleware(c: Ctx, next: Next) {
  const correlation = correlationId();
  c.set("correlationId", correlation);
  c.set("startedAt", Date.now());
  c.header("X-Correlation-Id", correlation);
  c.header("Cache-Control", "no-store");
  c.header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  assertRequestOrigin(c);
  if (
    PQ_REVIEW &&
    !["GET", "HEAD", "OPTIONS"].includes(c.req.method) &&
    c.req.path !== "/api/logout" &&
    c.req.header("X-Veylo-Suite") !== PQ_SUITE
  ) {
    throw new HTTPException(400, { message: "CLIENT_UPDATE_REQUIRED" });
  }
  if (!c.env.RATE_LIMITER) throw new HTTPException(503, { message: "RATE_LIMITER_REQUIRED" });
  const ip = c.req.header("CF-Connecting-IP") ?? "local";
  const auth = isAuthRateLimitedPath(c.req.path);
  if (auth) {
    if (!c.env.AUTH_LIMITER) throw new HTTPException(429, { message: "RATE_LIMITED" });
    await checkEdgeLimit(c.env.AUTH_LIMITER, ip);
  }
  await checkEdgeLimit(c.env.RATE_LIMITER, `${auth ? "auth" : "api"}:${ip}`);
  await next();
}
