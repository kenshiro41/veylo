import { type ScheduledController } from "@cloudflare/workers-types";
import { type Next, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import * as v from "valibot";
import { tokenHash } from "@veylo/auth";
import { D1AccountRepository } from "@veylo/db";
import { turnstileVerifySchema } from "@veylo/shared/requests";
import { checkedObject } from "@veylo/shared/validation";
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
import { deviceName } from "./devices/device-name"; // The internal Durable Object fetch uses the Worker's Request constructor.
import {
  correlationId,
  logFailure,
  logOperation,
  operationForPath,
} from "./observability/log-failure";
export type { Env } from "./context";
import { accountRoutes } from "./account/account-routes";
import { authRoutes } from "./auth/auth-routes";
import { deviceRoutes } from "./devices/device-routes";
import { syncRoutes } from "./sync/sync-routes";
import { workspacesRoutes } from "./workspaces/workspaces-routes";
export { PageRoom } from "./sync/page-room";
export const app = new Hono<AppEnv>();
app.use("*", secureHeaders());
app.use("*", (c: Ctx, next: Next) =>
  bodyLimit({ maxSize: c.req.path.startsWith("/api/files/") ? 7_100_000 : 1_100_000 })(c, next),
);
const ERROR_STATUS: Partial<Record<string, 400 | 401 | 403 | 404 | 409 | 422>> = {
  SESSION_EXPIRED: 401,
  DEVICE_REVOKED: 401,
  REAUTH_REQUIRED: 403,
  DEVICE_KEY_MISMATCH: 403,
  WORKSPACE_READ_ONLY: 403,
  ITEM_NOT_FOUND: 404,
  RECOVERY_KEY_INVALID: 400,
  KEY_REFRESH_REQUIRED: 422,
  SYNC_ROLLBACK: 409,
  MUTATION_REUSE: 409,
  LAST_APPROVED_DEVICE: 409,
  DEVICE_APPROVAL_CONFLICT: 409,
  RECOVERY_NOT_CONFIGURED: 409,
};

function isAuthRateLimitedPath(path: string) {
  return (
    path.startsWith("/api/auth/") ||
    path === "/api/turnstile/verify" ||
    path.startsWith("/api/devices/recover/")
  );
}

app.use("*", async (c: Ctx, next: Next) => {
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
});
app.onError((error, c) => {
  const context = {
    operation: operationForPath(c.req.path, c.req.method),
    appOrigin: c.env.APP_ORIGIN,
    correlationId: c.get("correlationId"),
    durationMs: Date.now() - c.get("startedAt"),
  };
  if (error instanceof HTTPException) {
    logOperation(context.operation, error.message || "HTTP_EXCEPTION", {
      ...context,
      status: error.status,
    });
    return c.json({ error: error.message }, error.status);
  }
  const status = ERROR_STATUS[error.message];
  if (status) {
    const code = error.message === "ITEM_NOT_FOUND" ? "NOT_FOUND" : error.message;
    logOperation(context.operation, code, { ...context, status });
    return c.json({ error: code }, status);
  }
  if (error instanceof v.ValiError || error instanceof SyntaxError) {
    logOperation(context.operation, "INVALID_REQUEST", { ...context, status: 400 });
    return c.json({ error: "INVALID_REQUEST" }, 400);
  }
  logFailure("API_REQUEST_FAILED", { ...context, status: 500 });
  return c.json({ error: "REQUEST_FAILED" }, 500);
});
app.get("/api/health", (c) => c.json({ ok: true }));
app.post("/api/turnstile/verify", async (c) => {
  const { token } = v.parse(turnstileVerifySchema, await c.req.json());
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
    verification = v.parse(
      v.nullable(
        checkedObject({
          success: v.optional(v.boolean()),
          hostname: v.optional(v.string()),
          action: v.optional(v.string()),
        }),
      ),
      await response.json(),
    );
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
const pendingAllowedPaths = new Set([
  "/api/me",
  "/api/logout",
  "/api/devices/socket",
  "/api/devices/recover/options",
  "/api/devices/recover/verify",
]);

function requiresTurnstileAlways(path: string) {
  return (
    path === "/api/turnstile/status" ||
    /^\/api\/auth\/(register|login)\/(options|verify)$/.test(path)
  );
}

async function verifyHumanClearance(c: Ctx) {
  if (!turnstileConfigured(c))
    throw new HTTPException(503, { message: "TURNSTILE_NOT_CONFIGURED" });
  const clearance = await getSignedCookie(c, c.env.TURNSTILE_SECRET_KEY, cookieName(c, "human"));
  const expiresAt = typeof clearance === "string" ? Number(clearance) : 0;
  if (Number.isFinite(expiresAt) && expiresAt > Date.now()) return null;
  logOperation(operationForPath(c.req.path, c.req.method), "TURNSTILE_REQUIRED", {
    appOrigin: c.env.APP_ORIGIN,
    correlationId: c.get("correlationId"),
    status: 403,
    durationMs: Date.now() - c.get("startedAt"),
  });
  return c.json({ error: "TURNSTILE_REQUIRED", sitekey: c.env.TURNSTILE_SITE_KEY }, 403);
}

async function isRevokedCookieDevice(c: Ctx) {
  const token = getCookie(c, cookieName(c, "device"));
  if (!token) return false;
  const device = await accounts(c).deviceByTokenHash(await tokenHash(token));
  return device?.status === "revoked";
}

async function authenticateSession(c: Ctx, value: string) {
  const row = await accounts(c).session(await tokenHash(value));
  if (!row) {
    const code = (await isRevokedCookieDevice(c)) ? "DEVICE_REVOKED" : "SESSION_EXPIRED";
    throw new HTTPException(401, { message: code });
  }
  if (row.device.status === "revoked") throw new HTTPException(401, { message: "DEVICE_REVOKED" });
  if (row.device.status === "rejected")
    throw new HTTPException(401, { message: "SESSION_EXPIRED" });
  c.set("session", row.session);
  c.set("device", row.device);
  const name = deviceName(c.req.header("User-Agent"));
  if (name && name !== row.device.name)
    await accounts(c).updateDeviceName(row.session.userId, row.device.id, name);
  c.set("approved", row.device.status === "approved");
  if (row.device.status !== "approved" && !pendingAllowedPaths.has(c.req.path))
    throw new HTTPException(403, { message: "DEVICE_APPROVAL_REQUIRED" });
}

app.use("/api/*", async (c: Ctx, next: Next) => {
  if (requiresTurnstileAlways(c.req.path)) {
    const denied = await verifyHumanClearance(c);
    if (denied) return denied;
    return next();
  }
  const value = getCookie(c, cookieName(c, "session"));
  if (!value) {
    if (c.req.path === "/api/me") throw new HTTPException(401, { message: "AUTH_REQUIRED" });
    const denied = await verifyHumanClearance(c);
    if (denied) return denied;
    throw new HTTPException(401, { message: "AUTH_REQUIRED" });
  }
  await authenticateSession(c, value);
  await next();
});
app.get("/api/turnstile/status", (c) => c.json({ ok: true }));
app.get("/api/me", async (c) => {
  const session = currentSession(c);
  const device = c.get("device");
  const approved = c.get("approved");
  const db = accounts(c);
  const [account, hasGrant] = await Promise.all([
    db.account(session.userId),
    approved ? db.hasDeviceGrant(session.userId, session.deviceId) : Promise.resolve(false),
  ]);
  return c.json({
    userId: session.userId,
    deviceId: session.deviceId,
    deviceName: device?.name ?? null,
    approved,
    deviceKeyEnrolled: Boolean(device?.signPublicKey),
    hasGrant,
    hasRecoveryKey: Boolean(account?.recoveryPublicKey),
    keyFingerprint: device?.keyFingerprint ?? null,
  });
});
export async function scheduled(_controller: ScheduledController, env: Env) {
  await new D1AccountRepository(env.DB).removeExpiredAuthData();
}
app.route("/", authRoutes);
app.route("/", workspacesRoutes);
app.route("/", accountRoutes);
app.route("/", deviceRoutes);
app.route("/", syncRoutes);
export default { fetch: app.fetch };
