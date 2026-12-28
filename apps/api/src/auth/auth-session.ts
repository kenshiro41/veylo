import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { randomToken, SESSION_LIFETIME, tokenHash } from "@veylo/auth";
import { authorizeErasure } from "@veylo/db";
import { type DeviceProof } from "@veylo/shared";
import { rejectRestoredAccount } from "../account/erasure";
import { currentSession, type Ctx, accounts, cookieName, cookie } from "../context";
import { assertDeviceProof, expectedDeviceKeys } from "../devices/device-proof";
import { notifyDeviceRoom } from "../devices/device-room";
import { resetAuthFailures } from "./auth-rate-limit";
import { prepareLoginDevice, persistLoginDevice } from "./login-device";

async function ensureReauthDevice(
  db: ReturnType<typeof accounts>,
  userId: string,
  deviceId: string,
) {
  const device = await db.deviceById(userId, deviceId);
  if (!device || device.status === "revoked" || device.status === "rejected") {
    throw new HTTPException(401, {
      message: device?.status === "revoked" ? "DEVICE_REVOKED" : "SESSION_EXPIRED",
    });
  }
  if (device.status !== "approved") {
    throw new HTTPException(403, { message: "DEVICE_APPROVAL_REQUIRED" });
  }
  return device;
}

export async function finishReauth(params: {
  c: Ctx;
  ch: { challenge: string };
  requestId?: string;
  deviceProof: DeviceProof;
  credential: { id: string; publicKey: string; counter: number };
  newCounter: number;
  rateLimitKeys: string[];
}) {
  const { c, ch, deviceProof, credential, newCounter, rateLimitKeys } = params;
  const db = accounts(c);
  const { userId, deviceId, familyId, id } = currentSession(c);
  const device = await ensureReauthDevice(db, userId, deviceId);
  const verifiedKeys = await assertDeviceProof(deviceProof, {
    purpose: "reauth",
    challenge: ch.challenge,
    expectedDeviceId: deviceId,
    expectedKeys: expectedDeviceKeys(device),
  });
  await resetAuthFailures(c, rateLimitKeys);
  // Hash the entire cookie for authentication. The suffix is a logout handle only.
  const raw = `${randomToken()}.${familyId ?? id}`;
  const rotated = await db.rotateSession({
    userId,
    deviceId,
    nextId: await tokenHash(raw),
    credential,
    newCounter,
    keys: verifiedKeys,
    enroll: !device.signPublicKey,
  });
  if (!rotated) throw new HTTPException(409, { message: "AUTH_RETRY" });
  cookie(c, "session", raw, SESSION_LIFETIME / 1000);
  if (
    params.requestId &&
    !(await authorizeErasure(c.env.DB, {
      oldSessionId: id,
      newSessionId: await tokenHash(raw),
      userId,
      requestId: params.requestId,
    }))
  ) {
    throw new HTTPException(409, { message: "ERASURE_CONFLICT" });
  }
  return c.json({ ok: true });
}

async function loginSessionResponse(
  c: Ctx,
  db: ReturnType<typeof accounts>,
  userId: string,
  device: { id: string; name: string; status: string },
) {
  const approved = device.status === "approved";
  const account = await db.account(userId);
  return {
    userId,
    deviceId: device.id,
    deviceName: device.name,
    approved,
    rpId: c.env.RP_ID,
    encryptedDisplayName: account?.encryptedDisplayName ?? null,
    ...(account?.recoveryPublicKey ? { hasRecoveryKey: true } : {}),
  };
}

export async function loginSession(params: {
  c: Ctx;
  ch: { userId: string | null; deviceId: string; challenge: string };
  deviceProof: DeviceProof;
  credential: { id: string; userId: string; counter: number };
  newCounter: number;
}) {
  const { c, ch, deviceProof, credential, newCounter } = params;
  const db = accounts(c);
  await rejectRestoredAccount(c, credential.userId);
  const { reusable, entries, verifiedKeys } = await prepareLoginDevice({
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
    entries,
    verifiedKeys,
  });
  const now = Date.now();
  const raw = randomToken();
  const previous = getCookie(c, cookieName(c, "session"));
  const started = await db.startPasskeySession(
    {
      id: await tokenHash(raw),
      verifiedKeys,
      userId: credential.userId,
      deviceId: device.id,
      expiresAt: now + SESSION_LIFETIME,
      reauthAt: now,
      createdAt: now,
    },
    credential.id,
    device.status === "approved" ? "approved" : "pending",
    previous ? await tokenHash(previous) : undefined,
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
  return c.json(await loginSessionResponse(c, db, credential.userId, device));
}
