import { type Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { type Ctx, assertRequestOrigin } from "../context";
import { correlationId } from "../observability/log-failure";

function isAuthRateLimitedPath(path: string) {
  // Registration pages share the API limit; each append is also bounded by its live challenge.
  return (
    (path.startsWith("/api/auth/") && path !== "/api/auth/register/history") ||
    path === "/api/turnstile/verify" ||
    path.startsWith("/api/devices/recover/")
  );
}

export async function requestMiddleware(c: Ctx, next: Next) {
  const correlation = correlationId();
  c.set("correlationId", correlation);
  c.set("startedAt", Date.now());
  c.header("X-Correlation-Id", correlation);
  c.header("Cache-Control", "no-store");
  c.header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  assertRequestOrigin(c);
  if (!c.env.RATE_LIMITER) throw new HTTPException(503, { message: "RATE_LIMITER_REQUIRED" });
  const ip = c.req.header("CF-Connecting-IP") ?? "local";
  const auth = isAuthRateLimitedPath(c.req.path);
  if (auth) {
    const authOk = c.env.AUTH_LIMITER && (await c.env.AUTH_LIMITER.limit({ key: ip })).success;
    if (!authOk) throw new HTTPException(429, { message: "RATE_LIMITED" });
  }
  if (!(await c.env.RATE_LIMITER.limit({ key: `${auth ? "auth" : "api"}:${ip}` })).success)
    throw new HTTPException(429, { message: "RATE_LIMITED" });
  await next();
}
