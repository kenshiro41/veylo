import {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { randomToken, SESSION_LIFETIME, tokenHash } from "@veylo/auth";
import {
  deviceKeyGrantSchema,
  deviceProofSchema,
  idSchema,
  type KeyBundle,
  keyBundleSchema,
  recoveryPublicKeySchema,
} from "@veylo/shared";
import {
  authPasskeyRoutes,
  passkeyNameSchema,
  registrationOptions,
  verifiedCredential,
} from "./auth-passkey-routes";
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
} from "./context";
import { deviceName } from "./device-name";
import {
  assertDeviceProof,
  assertSignedGrant,
  consumeChallenge,
  expectedDeviceKeys,
  findCookieDevice,
  issueChallenge,
} from "./device-proof";
import { notifyDeviceRoom } from "./device-room";

export const authRoutes = new Hono<AppEnv>();
authRoutes.route("/", authPasskeyRoutes);

const syncedKeyBundleSchema = keyBundleSchema.refine(
  (
    bundle,
  ): bundle is KeyBundle & {
    kdf: null;
    passkeyAccess: NonNullable<KeyBundle["passkeyAccess"]>;
  } => bundle.kdf === null && Boolean(bundle.passkeyAccess),
);

const registerVerifySchema = z.object({
  response: object<RegistrationResponseJSON>(),
  bundle: syncedKeyBundleSchema,
  deviceProof: deviceProofSchema,
  recoveryPublicKey: recoveryPublicKeySchema,
  passkeyName: passkeyNameSchema.optional(),
  deviceGrant: deviceKeyGrantSchema,
});

const loginOptionsBodySchema = z.object({
  expectedUserId: idSchema.optional(),
  knownDeviceId: idSchema.nullable().optional(),
});

const authVerifyBodySchema = z.object({
  response: object<AuthenticationResponseJSON>(),
  deviceProof: deviceProofSchema,
});

function assertInitialPasskeyAccess(
  bundle: z.infer<typeof syncedKeyBundleSchema>,
  credentialId: string,
) {
  const creds = bundle.passkeyAccess.credentials;
  if (creds.length > 1 || (creds.length === 1 && creds[0]?.id !== credentialId))
    throw new HTTPException(400, { message: "PASSKEY_WRAP_MISMATCH" });
}

authRoutes.post("/api/auth/register/options", async (c) => {
  const { bundleId } = z.object({ bundleId: idSchema }).parse(await c.req.json());
  if (await accounts(c).account(bundleId))
    throw new HTTPException(409, { message: "ACCOUNT_EXISTS" });
  const options = await registrationOptions(c, bundleId);
  const deviceId = await issueChallenge(c, "register", options.challenge, { userId: bundleId });
  return c.json({ ...options, deviceId });
});

authRoutes.post("/api/auth/register/verify", async (c) => {
  const ch = await consumeChallenge(c, "register");
  const { response, bundle, deviceProof, recoveryPublicKey, passkeyName, deviceGrant } =
    registerVerifySchema.parse(await c.req.json());
  if (ch.userId !== bundle.id) throw new HTTPException(400);
  const credential = await verifiedCredential(c, response, ch.challenge);
  assertInitialPasskeyAccess(bundle, credential.id);
  const verifiedKeys = await assertDeviceProof(deviceProof, {
    purpose: "register",
    challenge: ch.challenge,
    expectedDeviceId: ch.deviceId,
  });
  const accessKeyVersion = bundle.passkeyAccess.keyVersion ?? 1;
  await assertSignedGrant({
    grant: deviceGrant,
    userId: bundle.id,
    targetDeviceId: ch.deviceId,
    targetSignPublicKey: verifiedKeys.signPublicKey,
    targetEncryptPublicKey: verifiedKeys.encryptPublicKey,
    approverPublicKey: verifiedKeys.signPublicKey,
    expectedApproverDeviceId: ch.deviceId,
    expectedKind: "device",
    expectedAccessKeyVersion: accessKeyVersion,
  });
  const now = Date.now();
  const sessionToken = randomToken();
  const deviceToken = randomToken();
  const previous = getCookie(c, cookieName(c, "session"));
  await accounts(c).register({
    bundle,
    deviceId: ch.deviceId,
    deviceHash: await tokenHash(deviceToken),
    name: deviceName(c.req.header("User-Agent")) ?? "OS不明 · ブラウザ不明",
    ...verifiedKeys,
    recoveryPublicKey,
    accessKeyVersion,
    deviceGrant,
    sessionHash: await tokenHash(sessionToken),
    ...(previous ? { previousSessionHash: await tokenHash(previous) } : {}),
    expiresAt: now + SESSION_LIFETIME,
    credential: { ...credential, name: passkeyName ?? "" },
  });
  cookie(c, "session", sessionToken, SESSION_LIFETIME / 1000);
  cookie(c, "device", deviceToken, 365 * 86400);
  return c.json({ userId: bundle.id, deviceId: ch.deviceId, approved: true });
});

async function pickLoginCookieDevice(
  c: Ctx,
  expectedUserId: string | undefined,
  knownDeviceId: string | null | undefined,
) {
  const cookieDevice = await findCookieDevice(c);
  if (!cookieDevice) return;
  if (expectedUserId && cookieDevice.userId !== expectedUserId) return;
  const legacyOrMatched =
    cookieDevice.signPublicKey === null ||
    knownDeviceId === undefined ||
    knownDeviceId === cookieDevice.id;
  return legacyOrMatched ? cookieDevice : undefined;
}

authRoutes.post("/api/auth/login/options", async (c) => {
  const { expectedUserId, knownDeviceId } = loginOptionsBodySchema.parse(await c.req.json());
  const options = await generateAuthenticationOptions({
    rpID: c.env.RP_ID,
    userVerification: "required",
  });
  const reused = await pickLoginCookieDevice(c, expectedUserId, knownDeviceId);
  const targetDeviceId = reused ? reused.id : crypto.randomUUID();
  await issueChallenge(c, "login", options.challenge, {
    userId: expectedUserId ?? null,
    deviceId: targetDeviceId,
  });
  return c.json({
    ...options,
    deviceId: targetDeviceId,
    newDevice: !reused,
    enrollDeviceKey: Boolean(reused && reused.signPublicKey === null),
  });
});

authRoutes.post("/api/auth/reauth/options", async (c) => {
  const { id, userId, deviceId } = currentSession(c);
  const [options, device] = await Promise.all([
    generateAuthenticationOptions({ rpID: c.env.RP_ID, userVerification: "required" }),
    accounts(c).deviceById(userId, deviceId),
  ]);
  await issueChallenge(c, "reauth", options.challenge, { userId, sessionId: id, deviceId });
  return c.json({
    ...options,
    deviceId,
    enrollDeviceKey: device?.signPublicKey === null,
  });
});

function checkAssertionOwnership(
  purpose: "login" | "reauth",
  ch: { userId: string | null; sessionId: string | null },
  credentialUserId: string,
  sessionId?: string,
) {
  if (purpose === "reauth" && (credentialUserId !== ch.userId || ch.sessionId !== sessionId))
    throw new HTTPException(400);
  if (purpose === "login" && ch.userId !== null && ch.userId !== credentialUserId)
    throw new HTTPException(400, { message: "ACCOUNT_MISMATCH" });
}

async function verifyAssertion(
  c: Ctx,
  purpose: "login" | "reauth",
  ch: { challenge: string; userId: string | null; sessionId: string | null },
  response: AuthenticationResponseJSON,
) {
  const credential = await accounts(c).passkey(response.id);
  if (!credential) throw new HTTPException(400);
  checkAssertionOwnership(purpose, ch, credential.userId, c.get("session")?.id);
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
  return { credential, newCounter: result.authenticationInfo.newCounter };
}

async function finishReauth(params: {
  c: Ctx;
  ch: { challenge: string };
  deviceProof: z.infer<typeof deviceProofSchema>;
  credential: { id: string; counter: number };
  newCounter: number;
}) {
  const { c, ch, deviceProof, credential, newCounter } = params;
  const db = accounts(c);
  const { id: sessionId, userId, deviceId } = currentSession(c);
  const device = await db.deviceById(userId, deviceId);
  if (!device || device.status === "revoked" || device.status === "rejected")
    throw new HTTPException(401, {
      message: device?.status === "revoked" ? "DEVICE_REVOKED" : "SESSION_EXPIRED",
    });
  if (device.status !== "approved")
    throw new HTTPException(403, { message: "DEVICE_APPROVAL_REQUIRED" });
  const verifiedKeys = await assertDeviceProof(deviceProof, {
    purpose: "reauth",
    challenge: ch.challenge,
    expectedDeviceId: deviceId,
    expectedKeys: expectedDeviceKeys(device),
  });
  const updated = await db.advanceCounter(credential.id, credential.counter, newCounter);
  if (!updated) throw new HTTPException(409, { message: "AUTH_RETRY" });
  if (!device.signPublicKey) await db.enrollDeviceKey(userId, deviceId, verifiedKeys);
  await db.reauthenticate(sessionId);
  return c.json({ ok: true });
}

async function createPendingDevice(
  c: Ctx,
  userId: string,
  deviceId: string,
  verifiedKeys: { signPublicKey: string; encryptPublicKey: string; keyFingerprint: string },
) {
  const now = Date.now();
  const newToken = randomToken();
  const created = await accounts(c).addDevice({
    id: deviceId,
    userId,
    name: deviceName(c.req.header("User-Agent")) ?? "OS不明 · ブラウザ不明",
    tokenHash: await tokenHash(newToken),
    status: "pending",
    createdAt: now,
    lastSeenAt: now,
    ...verifiedKeys,
  });
  if (!created) throw new Error("Device insert failed");
  cookie(c, "device", newToken, 365 * 86400);
  return created;
}

async function lookupCookieDevice(c: Ctx) {
  const token = getCookie(c, cookieName(c, "device"));
  if (!token) return;
  return accounts(c).deviceByTokenHash(await tokenHash(token));
}

function validateLoginCookieDevice(
  c: Ctx,
  rawCookie: Awaited<ReturnType<typeof lookupCookieDevice>>,
  userId: string,
  expectedDeviceId: string,
) {
  if (!rawCookie || rawCookie.id !== expectedDeviceId) return;
  if (rawCookie.status === "revoked" || rawCookie.status === "rejected") {
    cookie(c, "device", "", 0);
    throw new HTTPException(409, { message: "AUTH_RETRY" });
  }
  if (rawCookie.userId !== userId) {
    cookie(c, "device", "", 0);
    throw new HTTPException(409, { message: "DEVICE_SWITCH_RETRY" });
  }
  return rawCookie;
}

async function prepareLoginDevice(params: {
  c: Ctx;
  userId: string;
  ch: { deviceId: string; challenge: string };
  deviceProof: z.infer<typeof deviceProofSchema>;
}) {
  const { c, userId, ch, deviceProof } = params;
  const rawCookie = await lookupCookieDevice(c);
  const reusable = validateLoginCookieDevice(c, rawCookie, userId, ch.deviceId);
  const verifiedKeys = await assertDeviceProof(deviceProof, {
    purpose: "login",
    challenge: ch.challenge,
    expectedDeviceId: ch.deviceId,
    expectedKeys: expectedDeviceKeys(reusable),
  });
  return { reusable, verifiedKeys };
}

async function persistLoginDevice(params: {
  c: Ctx;
  userId: string;
  deviceId: string;
  reusable: Awaited<ReturnType<typeof lookupCookieDevice>>;
  verifiedKeys: { signPublicKey: string; encryptPublicKey: string; keyFingerprint: string };
}) {
  const { c, userId, deviceId, reusable, verifiedKeys } = params;
  if (!reusable) return createPendingDevice(c, userId, deviceId, verifiedKeys);
  if (!reusable.signPublicKey) await accounts(c).enrollDeviceKey(userId, reusable.id, verifiedKeys);
  return reusable;
}

async function loginSessionResponse(
  db: ReturnType<typeof accounts>,
  userId: string,
  device: { id: string; name: string; status: string },
) {
  const approved = device.status === "approved";
  const account = approved ? undefined : await db.account(userId);
  return {
    userId,
    deviceId: device.id,
    deviceName: device.name,
    approved,
    ...(account?.recoveryPublicKey ? { hasRecoveryKey: true } : {}),
  };
}

async function loginSession(params: {
  c: Ctx;
  ch: { deviceId: string; challenge: string };
  deviceProof: z.infer<typeof deviceProofSchema>;
  credential: { id: string; userId: string; counter: number };
  newCounter: number;
}) {
  const { c, ch, deviceProof, credential, newCounter } = params;
  const db = accounts(c);
  const { reusable, verifiedKeys } = await prepareLoginDevice({
    c,
    userId: credential.userId,
    ch,
    deviceProof,
  });
  const updated = await db.advanceCounter(credential.id, credential.counter, newCounter);
  if (!updated) throw new HTTPException(409, { message: "AUTH_RETRY" });
  const device = await persistLoginDevice({
    c,
    userId: credential.userId,
    deviceId: ch.deviceId,
    reusable,
    verifiedKeys,
  });
  const now = Date.now();
  const raw = randomToken();
  const previous = getCookie(c, cookieName(c, "session"));
  if (previous) await db.removeSession(await tokenHash(previous));
  const started = await db.startPasskeySession(
    {
      id: await tokenHash(raw),
      userId: credential.userId,
      deviceId: device.id,
      expiresAt: now + SESSION_LIFETIME,
      reauthAt: now,
      createdAt: now,
    },
    credential.id,
  );
  if (!started) throw new HTTPException(409, { message: "AUTH_RETRY" });
  cookie(c, "session", raw, SESSION_LIFETIME / 1000);
  if (device.status === "pending") {
    c.executionCtx.waitUntil(
      notifyDeviceRoom(
        c.env,
        { userId: credential.userId, event: "pending", targetDeviceId: device.id },
        { appOrigin: c.env.APP_ORIGIN, correlationId: c.get("correlationId") },
      ),
    );
  }
  return c.json(await loginSessionResponse(db, credential.userId, device));
}

async function authenticate(c: Ctx, purpose: "login" | "reauth") {
  const ch = await consumeChallenge(c, purpose);
  const { response, deviceProof } = authVerifyBodySchema.parse(await c.req.json());
  const { credential, newCounter } = await verifyAssertion(c, purpose, ch, response);
  if (purpose === "reauth") return finishReauth({ c, ch, deviceProof, credential, newCounter });
  return loginSession({ c, ch, deviceProof, credential, newCounter });
}

authRoutes.post("/api/auth/login/verify", (c) => authenticate(c, "login"));
authRoutes.post("/api/auth/reauth/verify", (c) => authenticate(c, "reauth"));
