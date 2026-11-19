import {
  currentSession,
  type Env,
  type AppEnv,
  type Ctx,
  accounts,
  secure,
  cookieName,
  turnstileConfigured,
  cookie,
  assertRequestOrigin,
} from "./context";
import { logFailure } from "./log-failure";
import { type Next, Hono } from "hono";
import { D1AccountRepository } from "@veylo/db";
import { type ScheduledController } from "@cloudflare/workers-types";
import { tokenHash } from "@veylo/auth";
import { bodyLimit } from "hono/body-limit";
import { getCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";
import { deviceName } from "./device-name"; // The internal Durable Object fetch uses the Worker's Request constructor.
export type { Env } from "./context";
import { authRoutes } from "./auth-routes";
import { workspacesRoutes } from "./workspaces-routes";
import { accountRoutes } from "./account-routes";
import { syncRoutes } from "./sync-routes";
export { PageRoom } from "./page-room";
export const app = new Hono<AppEnv>();
app.use("*", secureHeaders());
app.use("*", (c: Ctx, next: Next) =>
  bodyLimit({ maxSize: c.req.path.startsWith("/api/files/") ? 7_100_000 : 1_100_000 })(c, next),
);
app.use("*", async (c: Ctx, next: Next) => {
  c.header("Cache-Control", "no-store");
  c.header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  assertRequestOrigin(c);
  if (!c.env.RATE_LIMITER) throw new HTTPException(503, { message: "RATE_LIMITER_REQUIRED" });
  const auth = c.req.path.startsWith("/api/auth/") || c.req.path === "/api/turnstile/verify";
  if (
    auth &&
    (!c.env.AUTH_LIMITER ||
      !(await c.env.AUTH_LIMITER.limit({ key: c.req.header("CF-Connecting-IP") ?? "local" }))
        .success)
  )
    throw new HTTPException(429, { message: "RATE_LIMITED" });
  if (
    !(
      await c.env.RATE_LIMITER.limit({
        key: `${auth ? "auth" : "api"}:${c.req.header("CF-Connecting-IP") ?? "local"}`,
      })
    ).success
  )
    throw new HTTPException(429, { message: "RATE_LIMITED" });
  await next();
});
app.onError((error, c) => {
  if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
  if (error.message === "SESSION_EXPIRED") return c.json({ error: error.message }, 401);
  if (error.message === "REAUTH_REQUIRED") return c.json({ error: error.message }, 403);
  if (error.message === "ITEM_NOT_FOUND") return c.json({ error: "NOT_FOUND" }, 404);
  if (error.message === "WORKSPACE_READ_ONLY") return c.json({ error: error.message }, 403);
  if (error.message === "KEY_REFRESH_REQUIRED") return c.json({ error: error.message }, 422);
  if (["SYNC_ROLLBACK", "MUTATION_REUSE", "LAST_APPROVED_DEVICE"].includes(error.message))
    return c.json({ error: error.message }, 409);
  if (error instanceof z.ZodError || error instanceof SyntaxError)
    return c.json({ error: "INVALID_REQUEST" }, 400);
  logFailure("API_REQUEST_FAILED");
  return c.json({ error: "REQUEST_FAILED" }, 500);
});
app.get("/api/health", (c) => c.json({ ok: true }));
app.post("/api/turnstile/verify", async (c) => {
  const { token } = z.object({ token: z.string().min(1).max(2048) }).parse(await c.req.json());
  const origin = new URL(c.env.APP_ORIGIN);
  const testKey = c.env.TURNSTILE_SECRET_KEY === "1x0000000000000000000000000000000AA";
  if (!turnstileConfigured(c))
    throw new HTTPException(503, { message: "TURNSTILE_NOT_CONFIGURED" });
  let verification;
  try {
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        secret: c.env.TURNSTILE_SECRET_KEY,
        response: token,
        remoteip: c.req.header("CF-Connecting-IP"),
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error("Siteverify failed");
    verification = z
      .object({
        success: z.boolean().optional(),
        hostname: z.string().optional(),
        action: z.string().optional(),
      })
      .nullable()
      .parse(await response.json());
  } catch {
    throw new HTTPException(503, { message: "TURNSTILE_UNAVAILABLE" });
  }
  if (
    verification?.success !== true ||
    (!testKey && (verification.hostname !== origin.hostname || verification.action !== "api"))
  )
    throw new HTTPException(403, { message: "TURNSTILE_INVALID" });
  const expiresAt = Date.now() + 3600000;
  await setSignedCookie(c, cookieName(c, "human"), String(expiresAt), c.env.TURNSTILE_SECRET_KEY, {
    httpOnly: true,
    secure: secure(c),
    sameSite: "Strict",
    path: "/",
    maxAge: 3600,
  });
  return c.json({ ok: true });
});
app.post("/api/logout", async (c) => {
  const raw = getCookie(c, cookieName(c, "session"));
  if (raw) await accounts(c).removeSession(await tokenHash(raw));
  for (const name of ["session", "human", "challenge"]) cookie(c, name, "", 0);
  return c.json({ ok: true });
});
app.use("/api/*", async (c: Ctx, next: Next) => {
  if (c.req.path === "/api/me" && !getCookie(c, cookieName(c, "session")))
    throw new HTTPException(401, { message: "AUTH_REQUIRED" });
  if (!turnstileConfigured(c))
    throw new HTTPException(503, { message: "TURNSTILE_NOT_CONFIGURED" });
  const clearance = await getSignedCookie(c, c.env.TURNSTILE_SECRET_KEY, cookieName(c, "human"));
  const expiresAt = typeof clearance === "string" ? Number(clearance) : 0;
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now())
    return c.json({ error: "TURNSTILE_REQUIRED", sitekey: c.env.TURNSTILE_SITE_KEY }, 403);
  c.set("turnstileExpiresAt", expiresAt);
  await next();
});
app.get("/api/turnstile/status", (c) => c.json({ ok: true }));
app.use("/api/*", async (c: Ctx, next: Next) => {
  if (/^\/api\/auth\/(register|login)\/(options|verify)$/.test(c.req.path)) return next();
  const value = getCookie(c, cookieName(c, "session"));
  if (!value) throw new HTTPException(401, { message: "AUTH_REQUIRED" });
  const row = await accounts(c).session(await tokenHash(value));
  if (!row || row.device.status === "revoked")
    throw new HTTPException(401, { message: "SESSION_EXPIRED" });
  c.set("session", row.session);
  const name = deviceName(c.req.header("User-Agent"));
  if (name && name !== row.device.name)
    await accounts(c).updateDeviceName(row.session.userId, row.device.id, name);
  c.set("approved", row.device.status === "approved");
  if (row.device.status !== "approved" && !["/api/me", "/api/logout"].includes(c.req.path))
    throw new HTTPException(403, { message: "DEVICE_APPROVAL_REQUIRED" });
  await next();
});
app.get("/api/me", (c) =>
  c.json({
    userId: currentSession(c).userId,
    deviceId: currentSession(c).deviceId,
    approved: c.get("approved"),
  }),
);
export async function scheduled(_controller: ScheduledController, env: Env) {
  await new D1AccountRepository(env.DB).removeExpiredAuthData();
}
app.route("/", authRoutes);
app.route("/", workspacesRoutes);
app.route("/", accountRoutes);
app.route("/", syncRoutes);
export default { fetch: app.fetch };
