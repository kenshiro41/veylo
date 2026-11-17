import type {
  Request as WorkerRequest,
  WebSocket as WorkerWebSocket,
  D1Database,
  R2Bucket,
  DurableObjectNamespace,
  ScheduledController,
} from "@cloudflare/workers-types";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { randomToken, REAUTH_LIFETIME, SESSION_LIFETIME, tokenHash } from "@veylo/auth";
import { D1AccountRepository, D1ItemRepository, type ChallengePurpose } from "@veylo/db";
import {
  attachmentSchema,
  idSchema,
  keyBundleSchema,
  mutationSchema,
  workspaceSchema,
  workspaceAccessSchema,
  envelopeSchema,
} from "@veylo/shared";
import { Hono, type Context, type Next } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, getSignedCookie, setCookie, setSignedCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";
import { deviceName } from "./device-name";
import { pushPage } from "./page-room";
// The internal Durable Object fetch uses the Worker's Request constructor.
declare const Request: typeof WorkerRequest;
export { PageRoom } from "./page-room";

export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  PAGES: DurableObjectNamespace;
  APP_ORIGIN: string;
  RP_ID: string;
  TURNSTILE_SITE_KEY: string;
  TURNSTILE_SECRET_KEY: string;
  RATE_LIMITER: { limit(options: { key: string }): Promise<{ success: boolean }> };
  AUTH_LIMITER: { limit(options: { key: string }): Promise<{ success: boolean }> };
}
type Session = NonNullable<Awaited<ReturnType<D1AccountRepository["session"]>>>["session"];
type AppEnv = {
  Bindings: Env;
  Variables: { session: Session; approved: boolean; turnstileExpiresAt: number };
};
type Ctx = Context<AppEnv>;
const accounts = (c: Ctx, requireRecent = false) =>
  new D1AccountRepository(
    c.env.DB,
    c.get("session")?.id,
    requireRecent ? REAUTH_LIFETIME : undefined,
  );
export const app = new Hono<AppEnv>();
const bytes = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const base64 = (b: Uint8Array) =>
  btoa(Array.from(b, (c) => String.fromCharCode(c)).join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const secure = (c: Ctx) => new URL(c.env.APP_ORIGIN).protocol === "https:";
const cookieName = (c: Ctx, name: string) => `${secure(c) ? "__Host-" : ""}veylo_${name}`;
function turnstileConfigured(c: Ctx) {
  const origin = new URL(c.env.APP_ORIGIN);
  const local =
    origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  const keys = [c.env.TURNSTILE_SITE_KEY, c.env.TURNSTILE_SECRET_KEY];
  return keys.every(Boolean) && (local || !keys.some((key) => /^[123]x000000/.test(key)));
}
function cookie(c: Ctx, name: string, value: string, maxAge: number) {
  setCookie(c, cookieName(c, name), value, {
    httpOnly: true,
    secure: secure(c),
    sameSite: "Strict",
    path: "/",
    maxAge,
  });
}
function recent(c: Ctx) {
  if (Date.now() - c.get("session").reauthAt > REAUTH_LIFETIME)
    throw new HTTPException(403, { message: "REAUTH_REQUIRED" });
}
const object = <T>() => z.custom<T>((v) => !!v && typeof v === "object" && !Array.isArray(v));
function assertRequestOrigin(c: Ctx) {
  if (
    !["GET", "HEAD", "OPTIONS"].includes(c.req.method) &&
    (c.req.header("Origin") !== c.env.APP_ORIGIN ||
      c.req.header("X-Veylo-Request") !== "1" ||
      c.req.header("Content-Type")?.split(";")[0] !== "application/json")
  )
    throw new HTTPException(403, { message: "ORIGIN_REJECTED" });
}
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
  if (error.message === "KEY_REFRESH_REQUIRED") return c.json({ error: error.message }, 422);
  if (["SYNC_ROLLBACK", "MUTATION_REUSE", "LAST_APPROVED_DEVICE"].includes(error.message))
    return c.json({ error: error.message }, 409);
  if (error instanceof z.ZodError || error instanceof SyntaxError)
    return c.json({ error: "INVALID_REQUEST" }, 400);
  console.error("API_REQUEST_FAILED");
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
    verification = (await response.json()) as {
      success?: boolean;
      hostname?: string;
      action?: string;
    };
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
async function challenge(
  c: Ctx,
  purpose: ChallengePurpose,
  value: string,
  userId: string | null,
  sessionId: string | null = null,
) {
  const raw = randomToken();
  await accounts(c).addChallenge({
    id: await tokenHash(raw),
    challenge: value,
    purpose,
    userId,
    sessionId,
    deviceId: crypto.randomUUID(),
    expiresAt: Date.now() + 300000,
  });
  cookie(c, "challenge", raw, 300);
}
async function consume(c: Ctx, purpose: ChallengePurpose) {
  const raw = getCookie(c, cookieName(c, "challenge"));
  if (!raw) throw new HTTPException(400, { message: "CHALLENGE_MISSING" });
  const row = await accounts(c).consumeChallenge(await tokenHash(raw), purpose);
  cookie(c, "challenge", "", 0);
  if (!row) throw new HTTPException(400, { message: "CHALLENGE_EXPIRED" });
  return row;
}
app.post("/api/auth/register/options", async (c) => {
  const { bundleId } = z.object({ bundleId: idSchema }).parse(await c.req.json());
  if (await accounts(c).account(bundleId))
    throw new HTTPException(409, { message: "ACCOUNT_EXISTS" });
  const options = await generateRegistrationOptions({
    rpName: "Veylo",
    rpID: c.env.RP_ID,
    userID: new TextEncoder().encode(bundleId),
    userName: bundleId,
    attestationType: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  await challenge(c, "register", options.challenge, bundleId);
  return c.json(options);
});
app.post("/api/auth/register/verify", async (c) => {
  const ch = await consume(c, "register");
  const { response, bundle } = z
    .object({
      response: object<RegistrationResponseJSON>(),
      bundle: keyBundleSchema,
    })
    .parse(await c.req.json());
  if (ch.userId !== bundle.id) throw new HTTPException(400);
  let verified;
  try {
    verified = await verifyRegistrationResponse({
      response,
      expectedChallenge: ch.challenge,
      expectedOrigin: c.env.APP_ORIGIN,
      expectedRPID: c.env.RP_ID,
      requireUserVerification: true,
    });
  } catch {
    throw new HTTPException(400, { message: "PASSKEY_INVALID" });
  }
  if (!verified.verified || !verified.registrationInfo) throw new HTTPException(400);
  const credential = verified.registrationInfo.credential;
  const now = Date.now();
  const sessionToken = randomToken();
  const deviceToken = randomToken();
  await accounts(c).register({
    bundle,
    deviceId: ch.deviceId,
    deviceHash: await tokenHash(deviceToken),
    name: deviceName(c.req.header("User-Agent")) ?? "OS不明 · ブラウザ不明",
    sessionHash: await tokenHash(sessionToken),
    expiresAt: now + SESSION_LIFETIME,
    credential: {
      id: credential.id,
      publicKey: base64(credential.publicKey),
      counter: credential.counter,
      transports: credential.transports ?? [],
    },
  });
  cookie(c, "session", sessionToken, SESSION_LIFETIME / 1000);
  cookie(c, "device", deviceToken, 365 * 86400);
  return c.json({ userId: bundle.id, deviceId: ch.deviceId, approved: true });
});
async function authOptions(c: Ctx, purpose: "login" | "reauth") {
  const options = await generateAuthenticationOptions({
    rpID: c.env.RP_ID,
    userVerification: "required",
  });
  await challenge(
    c,
    purpose,
    options.challenge,
    purpose === "reauth" ? c.get("session").userId : null,
    purpose === "reauth" ? c.get("session").id : null,
  );
  return c.json(options);
}
app.post("/api/auth/login/options", (c) => authOptions(c, "login"));
app.post("/api/auth/reauth/options", (c) => authOptions(c, "reauth"));
async function authenticate(c: Ctx, purpose: "login" | "reauth") {
  const ch = await consume(c, purpose);
  const response = object<AuthenticationResponseJSON>().parse(await c.req.json());
  const db = accounts(c);
  const credential = await db.passkey(response.id);
  if (
    !credential ||
    (purpose === "reauth" &&
      (credential.userId !== ch.userId || ch.sessionId !== c.get("session").id))
  )
    throw new HTTPException(400);
  let result;
  try {
    // Both ceremonies use discoverable credentials with the UTF-8 account ID as userID.
    if (response.response.userHandle !== base64(new TextEncoder().encode(credential.userId)))
      throw new Error("User handle does not match credential owner");
    result = await verifyAuthenticationResponse({
      response,
      expectedChallenge: ch.challenge,
      expectedOrigin: c.env.APP_ORIGIN,
      expectedRPID: c.env.RP_ID,
      requireUserVerification: true,
      credential: {
        id: credential.id,
        publicKey: bytes(credential.publicKey),
        counter: credential.counter,
        transports: credential.transports as AuthenticatorTransport[],
      },
    });
  } catch {
    throw new HTTPException(400, { message: "PASSKEY_INVALID" });
  }
  if (!result.verified) throw new HTTPException(400);
  const updated = await db.advanceCounter(
    credential.id,
    credential.counter,
    result.authenticationInfo.newCounter,
  );
  if (!updated) throw new HTTPException(409, { message: "AUTH_RETRY" });
  if (purpose === "reauth") {
    await db.reauthenticate(c.get("session").id);
    return c.json({ ok: true });
  }
  return loginSession(c, credential.userId, ch.deviceId);
}
async function loginSession(c: Ctx, userId: string, deviceId: string) {
  const db = accounts(c);
  const now = Date.now();
  const raw = randomToken();
  const deviceToken = getCookie(c, cookieName(c, "device"));
  let device = deviceToken
    ? await db.deviceByToken(userId, await tokenHash(deviceToken))
    : undefined;
  if (!device || device.status === "revoked") {
    const newToken = randomToken();
    device = await db.addDevice({
      id: deviceId,
      userId,
      name: deviceName(c.req.header("User-Agent")) ?? "OS不明 · ブラウザ不明",
      tokenHash: await tokenHash(newToken),
      status: "pending",
      createdAt: now,
      lastSeenAt: now,
    });
    cookie(c, "device", newToken, 365 * 86400);
  }
  if (!device) throw new Error("Device insert failed");
  const previous = getCookie(c, cookieName(c, "session"));
  if (previous) await db.removeSession(await tokenHash(previous));
  await db.startSession({
    id: await tokenHash(raw),
    userId,
    deviceId: device.id,
    expiresAt: now + SESSION_LIFETIME,
    reauthAt: now,
    createdAt: now,
  });
  cookie(c, "session", raw, SESSION_LIFETIME / 1000);
  return c.json({
    userId,
    deviceId: device.id,
    approved: device.status === "approved",
  });
}
app.post("/api/auth/login/verify", (c) => authenticate(c, "login"));
app.post("/api/auth/reauth/verify", (c) => authenticate(c, "reauth"));
app.get("/api/me", (c) =>
  c.json({
    userId: c.get("session").userId,
    deviceId: c.get("session").deviceId,
    approved: c.get("approved"),
  }),
);
app.get("/api/keys", async (c) => {
  const row = await accounts(c).account(c.get("session").userId);
  return c.json({ bundle: row!.bundle, version: row!.bundleVersion });
});
app.post("/api/keys", async (c) => {
  recent(c);
  const { bundle, baseVersion } = z
    .object({ bundle: keyBundleSchema, baseVersion: z.number().int().positive() })
    .parse(await c.req.json());
  const db = accounts(c, true);
  const userId = c.get("session").userId;
  const current = await db.account(userId);
  if (!current || current.bundleVersion !== baseVersion)
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  const valid =
    bundle.id === userId &&
    current.bundle.vaults.every((v) =>
      bundle.vaults.some(
        (n) =>
          n.id === v.id &&
          n.kind === v.kind &&
          (n.keyVersion === v.keyVersion || n.keyVersion === v.keyVersion + 1) &&
          n.previous.length >= v.previous.length,
      ),
    );
  if (!valid) throw new HTTPException(400, { message: "VAULT_IDENTITY_MISMATCH" });
  // The migration trigger updates normalized key rows in this same CAS transaction.
  const result = await db.updateKeys(userId, bundle, baseVersion);
  if (!result) throw new HTTPException(409, { message: "KEY_CONFLICT" });
  return c.json({ version: result.bundleVersion });
});
app.get("/api/devices", async (c) =>
  c.json(await accounts(c).listDevices(c.get("session").userId)),
);
app.post("/api/devices/:id/:action", async (c) => {
  recent(c);
  const id = idSchema.parse(c.req.param("id"));
  const action = z.enum(["approve", "revoke"]).parse(c.req.param("action"));
  if (!(await accounts(c, true).changeDevice(c.get("session").userId, id, action)))
    throw new HTTPException(404);
  return c.json({ ok: true });
});
app.get("/api/sessions", async (c) =>
  c.json(await accounts(c).listSessions(c.get("session").userId)),
);
app.post("/api/sessions/revoke", async (c) => {
  recent(c);
  await accounts(c, true).removeSessions(c.get("session").userId);
  for (const name of ["session", "human", "challenge"]) cookie(c, name, "", 0);
  return c.json({ ok: true });
});
app.get("/api/workspaces", async (c) =>
  c.json(await accounts(c).listWorkspaces(c.get("session").userId)),
);
async function validAccess(c: Ctx, access: z.infer<typeof workspaceAccessSchema>) {
  const account = await accounts(c).account(c.get("session").userId);
  const vault = account!.bundle.vaults.find((v) => v.id === access.vaultId && v.kind === "notes");
  if (!vault || ![vault, ...vault.previous].some((v) => v.keyVersion === access.keyVersion))
    throw new HTTPException(400, { message: "INVALID_WORKSPACE_KEY" });
}
app.post("/api/workspaces", async (c) => {
  const workspace = workspaceSchema
    .extend({ access: workspaceAccessSchema, metadata: envelopeSchema })
    .parse(await c.req.json());
  const userId = c.get("session").userId;
  if (workspace.ownerId !== userId) throw new HTTPException(400);
  await validAccess(c, workspace.access);
  await accounts(c).createWorkspace(userId, workspace);
  return c.json(workspace, 201);
});
app.put("/api/workspaces/:id", async (c) => {
  const id = idSchema.parse(c.req.param("id"));
  const { metadata } = z.object({ metadata: envelopeSchema }).parse(await c.req.json());
  const userId = c.get("session").userId;
  const vault = await accounts(c).vault(userId, id);
  if (!vault || vault.userId !== userId || !["notes", "workspace"].includes(vault.kind))
    throw new HTTPException(403);
  await accounts(c).renameWorkspace(userId, id, metadata);
  return c.json({ ok: true });
});
app.post("/api/workspaces/:id/stop-sharing", async (c) => {
  recent(c);
  const id = idSchema.parse(c.req.param("id"));
  const { access, metadata, baseVersion } = z
    .object({
      access: workspaceAccessSchema,
      metadata: envelopeSchema,
      baseVersion: z.number().int().min(1).max(100),
    })
    .parse(await c.req.json());
  const userId = c.get("session").userId;
  const vault = await accounts(c).vault(userId, id);
  if (!vault || vault.userId !== userId || vault.kind !== "workspace" || vault.deleted)
    throw new HTTPException(403);
  await validAccess(c, access);
  if (
    !(await accounts(c, true).stopSharing(
      userId,
      { id, ownerId: userId, access, metadata },
      baseVersion,
    ))
  )
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  return c.json({ ok: true });
});
const invitationTokenSchema = z.object({
  id: idSchema,
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
app.post("/api/workspaces/:id/invitations", async (c) => {
  const workspaceId = idSchema.parse(c.req.param("id"));
  const { id, token, encryptedKey, keyVersion } = invitationTokenSchema
    .extend({ encryptedKey: envelopeSchema, keyVersion: z.number().int().positive().default(1) })
    .parse(await c.req.json());
  const vault = await accounts(c).vault(c.get("session").userId, workspaceId);
  if (!vault || vault.userId !== c.get("session").userId || vault.kind !== "workspace")
    throw new HTTPException(403);
  const expiresAt = Date.now() + 7 * 86400000;
  const result = await accounts(c).addInvitation(
    {
      id,
      workspaceId,
      tokenHash: await tokenHash(token),
      encryptedKey,
      expiresAt,
    },
    keyVersion,
    c.get("session").userId,
  );
  if (result.meta.changes !== 1) throw new HTTPException(409, { message: "KEY_CONFLICT" });
  return c.json({ expiresAt }, 201);
});
app.post("/api/workspaces/invitations/preview", async (c) => {
  const { id, token } = invitationTokenSchema.parse(await c.req.json());
  const invitation = await accounts(c).invitation(id, await tokenHash(token));
  if (!invitation) throw new HTTPException(404, { message: "INVITATION_EXPIRED" });
  return c.json(invitation);
});
app.post("/api/workspaces/join", async (c) => {
  const { id, token, access } = invitationTokenSchema
    .extend({ access: workspaceAccessSchema })
    .parse(await c.req.json());
  await validAccess(c, access);
  if (
    !(await accounts(c).joinWorkspace(c.get("session").userId, id, await tokenHash(token), access))
  )
    throw new HTTPException(409, { message: "INVITATION_UNAVAILABLE" });
  return c.json({ ok: true });
});
app.get("/api/sync", async (c) => {
  const workspaceId = c.req.query("workspace");
  const userId = c.get("session").userId;
  const vault = workspaceId && (await accounts(c).vault(userId, idSchema.parse(workspaceId)));
  if (workspaceId && (!vault || vault.kind !== "workspace")) throw new HTTPException(404);
  return c.json(
    await new D1ItemRepository(c.env.DB).pull(
      vault ? vault.userId : userId,
      z.coerce
        .number()
        .int()
        .nonnegative()
        .parse(c.req.query("cursor") ?? "0"),
      ...(workspaceId ? [workspaceId] : []),
    ),
  );
});
app.post("/api/sync", async (c) => {
  const mutation = mutationSchema.parse(await c.req.json());
  const userId = c.get("session").userId;
  const result = await pushPage(c.env, userId, mutation, c.get("session").id);
  if (result.ok) {
    const vault = await accounts(c).vault(userId, mutation.item.vaultId);
    const roomUser = vault?.kind === "workspace" ? mutation.item.vaultId : userId;
    const response = await c.env.PAGES.get(
      c.env.PAGES.idFromName(`${roomUser}:${mutation.item.id}`),
    ).fetch(
      new Request(`https://page.internal/${mutation.item.id}`, {
        method: "POST",
        headers: {
          "X-Veylo-Session": c.get("session").id,
          "X-Veylo-User": userId,
          "X-Veylo-Human-Expires": String(c.get("turnstileExpiresAt")),
          ...(vault?.kind === "workspace" ? { "X-Veylo-Workspace": vault.id } : {}),
        },
        body: JSON.stringify(result.event),
      }),
    );
    if (!response.ok) throw new HTTPException(503, { message: "REALTIME_UNAVAILABLE" });
  }
  return result.ok
    ? c.json(result.event)
    : c.json({ item: result.item, version: result.version }, 409);
});
app.get("/api/pages/:id/socket", async (c) => {
  if (c.req.header("Origin") !== c.env.APP_ORIGIN)
    throw new HTTPException(403, { message: "ORIGIN_REJECTED" });
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket")
    return c.json({ error: "WEBSOCKET_REQUIRED" }, 426);
  const id = idSchema.parse(c.req.param("id"));
  const session = c.get("session");
  const workspaceId = c.req.query("workspace");
  if (workspaceId) {
    const vault = await accounts(c).vault(session.userId, idSchema.parse(workspaceId));
    if (!vault || vault.kind !== "workspace") throw new HTTPException(404);
  }
  const response = await c.env.PAGES.get(
    c.env.PAGES.idFromName(`${workspaceId ?? session.userId}:${id}`),
  ).fetch(
    new Request(`https://page.internal/${id}`, {
      headers: {
        Upgrade: "websocket",
        "X-Veylo-Session": session.id,
        "X-Veylo-User": session.userId,
        "X-Veylo-Human-Expires": String(c.get("turnstileExpiresAt")),
        ...(workspaceId ? { "X-Veylo-Workspace": workspaceId } : {}),
      },
    }),
  );
  // Binding responses have immutable headers; Hono's security middleware adds headers.
  return new Response(
    response.body as BodyInit | null,
    {
      status: response.status,
      headers: response.headers,
      webSocket: response.webSocket,
    } as ResponseInit & { webSocket: WorkerWebSocket | null },
  );
});
async function storeImmutableAttachment(
  c: Ctx,
  id: string,
  objectKey: string,
  asset: z.infer<typeof attachmentSchema>,
) {
  const db = accounts(c);
  await db.assertAuthorized(c.get("session").userId);
  const registered = await db.attachment(id);
  if (registered && registered.vaultId !== asset.vaultId)
    throw new HTTPException(409, { message: "IMMUTABLE_FILE" });
  objectKey = registered?.objectKey ?? `${objectKey}/${crypto.randomUUID()}`;
  const serialized = JSON.stringify(asset);
  const existing = await c.env.FILES.get(objectKey);
  if (existing && (await existing.text()) !== serialized)
    throw new HTTPException(409, { message: "IMMUTABLE_FILE" });
  if (!existing) {
    const stored = await c.env.FILES.put(objectKey, serialized, {
      httpMetadata: { contentType: "application/octet-stream" },
      onlyIf: { etagDoesNotMatch: "*" },
    });
    if (!stored) throw new HTTPException(409);
  }
  return { objectKey, created: !existing };
}
async function uploadAttachment(
  c: Ctx,
  asset: z.infer<typeof attachmentSchema>,
  ownerId: string,
  objectKey: string,
) {
  const { id } = asset;
  const userId = c.get("session").userId;
  const db = accounts(c);
  const upload = await storeImmutableAttachment(c, id, objectKey, asset);
  try {
    const stored = await db.addAttachment(
      {
        id,
        userId: ownerId,
        vaultId: asset.vaultId,
        objectKey: upload.objectKey,
        createdAt: Date.now(),
      },
      asset.keyVersion,
      userId,
    );
    if (stored.meta.changes === 0) {
      await db.assertAuthorized(userId);
      if (!(await db.attachment(id)))
        throw new HTTPException(422, { message: "KEY_REFRESH_REQUIRED" });
      // Another request may have registered the same immutable attachment first.
      await storeImmutableAttachment(c, id, objectKey, asset);
    }
  } finally {
    const registered = await db.attachment(id);
    if (upload.created && registered?.objectKey !== upload.objectKey)
      await c.env.FILES.delete(upload.objectKey);
  }
}
app.put("/api/files/:id", async (c) => {
  const asset = attachmentSchema.parse(await c.req.json());
  const id = idSchema.parse(c.req.param("id"));
  const userId = c.get("session").userId;
  const db = accounts(c);
  const vault = await db.vault(userId, asset.vaultId);
  if (asset.id !== id || !vault || vault.deleted || !["notes", "workspace"].includes(vault.kind))
    throw new HTTPException(404);
  if (asset.keyVersion !== vault.keyVersion)
    throw new HTTPException(422, { message: "KEY_REFRESH_REQUIRED" });
  const ownerId = vault.userId ?? userId;
  const objectKey = `${ownerId}/${id}${asset.keyVersion === 1 ? "" : `/${asset.keyVersion}`}`;
  await uploadAttachment(c, asset, ownerId, objectKey);
  return c.json({ id });
});
app.get("/api/files/:id", async (c) => {
  const id = idSchema.parse(c.req.param("id"));
  const db = accounts(c);
  const userId = c.get("session").userId;
  const attachment = await db.attachment(id);
  if (!attachment || !(await db.vault(userId, attachment.vaultId))) throw new HTTPException(404);
  const file = await c.env.FILES.get(attachment.objectKey);
  if (!file) throw new HTTPException(404);
  return c.json(attachmentSchema.parse(JSON.parse(await file.text())));
});
export async function scheduled(_controller: ScheduledController, env: Env) {
  await new D1AccountRepository(env.DB).removeExpiredAuthData();
}
export default app;
