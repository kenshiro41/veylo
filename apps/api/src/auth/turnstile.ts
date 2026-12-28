import { getSignedCookie, setSignedCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { turnstileVerifySchema } from "@veylo/shared/requests";
import { turnstileOrigin } from "@veylo/shared/turnstile";
import { checkedObject } from "@veylo/shared/validation";
import { type Ctx, secure, cookieName, turnstileConfigured } from "../context";
import { logOperation, operationForPath } from "../observability/log-failure";

export async function verifyTurnstile(c: Ctx) {
  const { token } = v.parse(turnstileVerifySchema, await c.req.json());
  const turnstileHostname = new URL(turnstileOrigin(c.env.APP_ORIGIN)).hostname;
  const testKey = c.env.TURNSTILE_SECRET_KEY === "1x0000000000000000000000000000000AA";
  if (!turnstileConfigured(c)) {
    throw new HTTPException(503, { message: "TURNSTILE_NOT_CONFIGURED" });
  }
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
    (!testKey && (verification.hostname !== turnstileHostname || verification.action !== "api"))
  ) {
    throw new HTTPException(403, { message: "TURNSTILE_INVALID" });
  }
  const expiresAt = Date.now() + 3600000;
  await setSignedCookie(c, cookieName(c, "human"), String(expiresAt), c.env.TURNSTILE_SECRET_KEY, {
    httpOnly: true,
    secure: secure(c),
    sameSite: "Strict",
    path: "/",
    maxAge: 3600,
  });
  return c.json({ ok: true });
}

export function requiresTurnstileAlways(path: string) {
  return (
    path === "/api/turnstile/status" ||
    path === "/api/auth/register/history" ||
    /^\/api\/auth\/(register|login)\/(options|verify)$/.test(path)
  );
}

export async function verifyHumanClearance(c: Ctx) {
  if (!turnstileConfigured(c)) {
    throw new HTTPException(503, { message: "TURNSTILE_NOT_CONFIGURED" });
  }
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
