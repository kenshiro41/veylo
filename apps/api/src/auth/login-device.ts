import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { randomToken, tokenHash } from "@veylo/auth";
import { type DeviceProof } from "@veylo/shared";
import { type Ctx, accounts, cookieName, cookie } from "../context";
import { deviceName } from "../devices/device-name";
import { assertDeviceProof, expectedDeviceKeys, findCookieDevice } from "../devices/device-proof";

export async function pickLoginCookieDevice(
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

export async function prepareLoginDevice(params: {
  c: Ctx;
  userId: string;
  ch: { deviceId: string; challenge: string };
  deviceProof: DeviceProof;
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

export async function persistLoginDevice(params: {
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
