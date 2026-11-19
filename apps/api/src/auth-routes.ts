import {
  currentSession,
  type AppEnv,
  type Ctx,
  accounts,
  bytes,
  base64,
  cookieName,
  cookie,
  object,
  recent,
} from "./context";
import { Hono } from "hono";
import { type ChallengePurpose } from "@veylo/db";
import {
  credentialIdSchema,
  idSchema,
  keyBundleSchema,
  preservesPasskeyAccess,
  requireValue,
} from "@veylo/shared";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { randomToken, SESSION_LIFETIME, tokenHash } from "@veylo/auth";
import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { deviceName } from "./device-name"; // The internal Durable Object fetch uses the Worker's Request constructor.
export const authRoutes = new Hono<AppEnv>();
async function challenge(
  c: Ctx,
  purpose: ChallengePurpose,
  value: string,
  { userId, sessionId = null }: { userId: string | null; sessionId?: string | null },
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
function registrationOptions(c: Ctx, userId: string, excludeCredentials?: { id: string }[]) {
  return generateRegistrationOptions({
    rpName: "Veylo",
    rpID: c.env.RP_ID,
    userID: new TextEncoder().encode(userId),
    userName: userId,
    excludeCredentials,
    attestationType: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
}
async function verifiedCredential(
  c: Ctx,
  response: RegistrationResponseJSON,
  expectedChallenge: string,
) {
  let verified;
  try {
    verified = await verifyRegistrationResponse({
      response,
      expectedChallenge,
      expectedOrigin: c.env.APP_ORIGIN,
      expectedRPID: c.env.RP_ID,
      requireUserVerification: true,
    });
  } catch {
    throw new HTTPException(400, { message: "PASSKEY_INVALID" });
  }
  if (!verified.verified) throw new HTTPException(400);
  if (!Object.hasOwn(verified, "registrationInfo")) throw new HTTPException(400);
  const { credential } = verified.registrationInfo;
  return {
    id: credential.id,
    publicKey: base64(credential.publicKey),
    counter: credential.counter,
    transports: credential.transports ?? [],
  };
}
authRoutes.post("/api/auth/register/options", async (c) => {
  const { bundleId } = z.object({ bundleId: idSchema }).parse(await c.req.json());
  if (await accounts(c).account(bundleId))
    throw new HTTPException(409, { message: "ACCOUNT_EXISTS" });
  const options = await registrationOptions(c, bundleId);
  await challenge(c, "register", options.challenge, { userId: bundleId });
  return c.json(options);
});
authRoutes.post("/api/auth/register/verify", async (c) => {
  const ch = await consume(c, "register");
  const { response, bundle } = z
    .object({ response: object<RegistrationResponseJSON>(), bundle: keyBundleSchema })
    .parse(await c.req.json());
  if (ch.userId !== bundle.id) throw new HTTPException(400);
  const credential = await verifiedCredential(c, response, ch.challenge);
  if (
    bundle.passkeyAccess &&
    (bundle.passkeyAccess.credentials.length !== 1 ||
      bundle.passkeyAccess.credentials[0]?.id !== credential.id)
  )
    throw new HTTPException(400, { message: "PASSKEY_WRAP_MISMATCH" });
  const now = Date.now();
  const sessionToken = randomToken();
  const deviceToken = randomToken();
  const previous = getCookie(c, cookieName(c, "session"));
  await accounts(c).register({
    bundle,
    deviceId: ch.deviceId,
    deviceHash: await tokenHash(deviceToken),
    name: deviceName(c.req.header("User-Agent")) ?? "OS不明 · ブラウザ不明",
    sessionHash: await tokenHash(sessionToken),
    ...(previous ? { previousSessionHash: await tokenHash(previous) } : {}),
    expiresAt: now + SESSION_LIFETIME,
    credential,
  });
  cookie(c, "session", sessionToken, SESSION_LIFETIME / 1000);
  cookie(c, "device", deviceToken, 365 * 86400);
  return c.json({ userId: bundle.id, deviceId: ch.deviceId, approved: true });
});
authRoutes.post("/api/auth/passkeys/options", async (c) => {
  recent(c);
  const { userId, id: sessionId } = currentSession(c);
  const options = await registrationOptions(c, userId, await accounts(c).passkeyIds(userId));
  await challenge(c, "add-passkey", options.challenge, { userId, sessionId });
  return c.json(options);
});
authRoutes.post("/api/auth/passkeys/verify", async (c) => {
  recent(c);
  const { userId, id: sessionId } = currentSession(c);
  const ch = await consume(c, "add-passkey");
  if (ch.sessionId !== sessionId || ch.userId !== userId) throw new HTTPException(400);
  const body = object<
    | RegistrationResponseJSON
    | {
        response: RegistrationResponseJSON;
        bundle: unknown;
        baseVersion: unknown;
      }
  >().parse(await c.req.json());
  if ("bundle" in body) return addUnlockPasskey(c, userId, ch.challenge, body);
  const response = body;
  const credential = await verifiedCredential(c, response, ch.challenge);
  if (!(await accounts(c, true).addPasskey(userId, credential)))
    throw new HTTPException(409, { message: "PASSKEY_EXISTS" });
  return c.json({ ok: true }, 201);
});
async function addUnlockPasskey(c: Ctx, userId: string, expectedChallenge: string, input: unknown) {
  const { response, bundle, baseVersion } = z
    .object({
      response: object<RegistrationResponseJSON>(),
      bundle: keyBundleSchema,
      baseVersion: z.number().int().positive(),
    })
    .parse(input);
  const credential = await verifiedCredential(c, response, expectedChallenge);
  const db = accounts(c, true);
  const current = await db.account(userId);
  if (!current || current.bundleVersion !== baseVersion)
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  if (!addsCredential(keyBundleSchema.parse(current.bundle), bundle, credential.id))
    throw new HTTPException(400, { message: "PASSKEY_WRAP_MISMATCH" });
  if (!(await db.addUnlockPasskey(userId, credential, bundle, baseVersion)))
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  return c.json({ version: baseVersion + 1 }, 201);
}
function addsCredential(
  previous: z.infer<typeof keyBundleSchema>,
  next: z.infer<typeof keyBundleSchema>,
  credentialId: string,
) {
  const access = previous.passkeyAccess;
  const entries = next.passkeyAccess?.credentials;
  return (
    access &&
    entries &&
    next.id === previous.id &&
    JSON.stringify(previous.vaults) === JSON.stringify(next.vaults) &&
    preservesPasskeyAccess(previous, next) &&
    entries.length === access.credentials.length + 1 &&
    entries.some(({ id }) => id === credentialId)
  );
}
authRoutes.get("/api/auth/passkeys", async (c) => {
  const { userId } = currentSession(c);
  const db = accounts(c);
  const { bundle } = requireValue(await db.account(userId));
  const access = keyBundleSchema.parse(bundle).passkeyAccess;
  return c.json(
    (await db.passkeyIds(userId)).map(({ id }) => ({
      id,
      unlocks: !!access?.credentials.some((entry) => entry.id === id),
    })),
  );
});
authRoutes.post("/api/auth/passkeys/:id/revoke", async (c) => {
  recent(c);
  const id = credentialIdSchema.parse(c.req.param("id"));
  const { userId } = currentSession(c);
  const db = accounts(c, true);
  const current = requireValue(await db.account(userId));
  if (!(await db.revokePasskey(userId, id, current)))
    throw new HTTPException(409, { message: "PASSKEY_REVOKE_CONFLICT" });
  cookie(c, "session", "", 0);
  return c.json({ ok: true });
});
async function authOptions(
  c: Ctx,
  purpose: "login" | "reauth",
  userId: string | null,
  sessionId?: string,
) {
  const options = await generateAuthenticationOptions({
    rpID: c.env.RP_ID,
    userVerification: "required",
  });
  await challenge(c, purpose, options.challenge, { userId, sessionId });
  return c.json(options);
}
authRoutes.post("/api/auth/login/options", async (c) => {
  const { expectedUserId } = z
    .object({ expectedUserId: idSchema.optional() })
    .parse(await c.req.json());
  return authOptions(c, "login", expectedUserId ?? null);
});
authRoutes.post("/api/auth/reauth/options", (c) => {
  const { id, userId } = currentSession(c);
  return authOptions(c, "reauth", userId, id);
});
async function authenticate(c: Ctx, purpose: "login" | "reauth") {
  const ch = await consume(c, purpose);
  const response = object<AuthenticationResponseJSON>().parse(await c.req.json());
  const db = accounts(c);
  const credential = await db.passkey(response.id);
  if (
    !credential ||
    (purpose === "reauth" &&
      (credential.userId !== ch.userId || ch.sessionId !== currentSession(c).id))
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
        transports: credential.transports,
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
    await db.reauthenticate(currentSession(c).id);
    return c.json({ ok: true });
  }
  return loginSession(c, credential.userId, ch, credential.id);
}
async function loginSession(
  c: Ctx,
  userId: string,
  ch: { deviceId: string; userId: string | null },
  credentialId: string,
) {
  if (ch.userId !== null && ch.userId !== userId)
    throw new HTTPException(400, { message: "ACCOUNT_MISMATCH" });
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
      id: ch.deviceId,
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
  const started = await db.startPasskeySession(
    {
      id: await tokenHash(raw),
      userId,
      deviceId: device.id,
      expiresAt: now + SESSION_LIFETIME,
      reauthAt: now,
      createdAt: now,
    },
    credentialId,
  );
  if (!started) throw new HTTPException(409, { message: "AUTH_RETRY" });
  cookie(c, "session", raw, SESSION_LIFETIME / 1000);
  return c.json({ userId, deviceId: device.id, approved: device.status === "approved" });
}
authRoutes.post("/api/auth/login/verify", (c) => authenticate(c, "login"));
authRoutes.post("/api/auth/reauth/verify", (c) => authenticate(c, "reauth"));
