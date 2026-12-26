import { HTTPException } from "hono/http-exception";
import { randomToken, tokenHash } from "@veylo/auth";
import { type DeviceProof } from "@veylo/shared";
import { type Ctx, accounts } from "../context";
import { deviceName } from "../devices/device-name";
import { assertDeviceProof, expectedDeviceKeys } from "../devices/device-proof";
import {
  type CookieDevice,
  type CookieDeviceEntry,
  lookupCookieDevices,
  promoteDeviceCookieToken,
  pruneUserDeviceCookieToken,
  upsertDeviceCookieToken,
} from "./device-cookie";

function isActiveDevice(device: CookieDevice | undefined): device is CookieDevice {
  return Boolean(device && device.status !== "revoked" && device.status !== "rejected");
}

function matchesKnownDevice(device: CookieDevice, knownDeviceId: string | null | undefined) {
  return (
    device.signPublicKey === null || knownDeviceId === undefined || knownDeviceId === device.id
  );
}

export async function pickLoginCookieDevice(
  c: Ctx,
  expectedUserId: string | undefined,
  knownDeviceId: string | null | undefined,
) {
  if (!expectedUserId && knownDeviceId === null) return;
  const entries = await lookupCookieDevices(c);
  for (const { device } of entries) {
    if (!isActiveDevice(device)) continue;
    if (expectedUserId && device.userId !== expectedUserId) continue;
    if (matchesKnownDevice(device, knownDeviceId)) return device;
  }
}

async function createPendingDevice(params: {
  c: Ctx;
  userId: string;
  deviceId: string;
  verifiedKeys: { signPublicKey: string; encryptPublicKey: string; keyFingerprint: string };
  entries: CookieDeviceEntry[];
}) {
  const { c, userId, deviceId, verifiedKeys, entries } = params;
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
  if (!created) throw new HTTPException(409, { message: "AUTH_RETRY" });
  upsertDeviceCookieToken(c, userId, newToken, entries);
  return created;
}

function resolveScopedEntry(
  c: Ctx,
  entries: CookieDeviceEntry[],
  userId: string,
  expectedDeviceId: string,
) {
  const match = entries.find((entry) => entry.device?.id === expectedDeviceId);
  if (!match?.device) return;
  if (!isActiveDevice(match.device)) {
    pruneUserDeviceCookieToken(c, userId, entries);
    throw new HTTPException(409, { message: "AUTH_RETRY" });
  }
  if (match.device.userId !== userId) {
    throw new HTTPException(409, { message: "DEVICE_SWITCH_RETRY" });
  }
  return match;
}

function resolveUnscopedEntry(
  c: Ctx,
  entries: CookieDeviceEntry[],
  userId: string,
  proofDeviceId: string,
) {
  const foreign = entries.find(
    (entry) => entry.device?.id === proofDeviceId && entry.device.userId !== userId,
  );
  if (foreign) throw new HTTPException(409, { message: "DEVICE_SWITCH_RETRY" });
  const match = entries.find(
    (entry) => entry.device?.userId === userId && entry.device.id === proofDeviceId,
  );
  if (match && !isActiveDevice(match.device)) {
    pruneUserDeviceCookieToken(c, userId, entries);
    throw new HTTPException(409, { message: "AUTH_RETRY" });
  }
  return match;
}

export async function prepareLoginDevice(params: {
  c: Ctx;
  userId: string;
  ch: { userId: string | null; deviceId: string; challenge: string };
  deviceProof: DeviceProof;
}) {
  const { c, userId, ch, deviceProof } = params;
  const entries = await lookupCookieDevices(c);
  if (ch.userId !== null) {
    const reusable = resolveScopedEntry(c, entries, userId, ch.deviceId);
    const verifiedKeys = await assertDeviceProof(deviceProof, {
      purpose: "login",
      challenge: ch.challenge,
      expectedDeviceId: ch.deviceId,
      expectedKeys: expectedDeviceKeys(reusable?.device),
    });
    return { reusable, entries, verifiedKeys };
  }
  const reusable = resolveUnscopedEntry(c, entries, userId, deviceProof.deviceId);
  const expectedDeviceId = reusable?.device?.id ?? deviceProof.deviceId;
  if (!reusable && deviceProof.deviceId !== ch.deviceId) {
    await assertDeviceProof(deviceProof, {
      purpose: "login",
      challenge: ch.challenge,
      expectedDeviceId: deviceProof.deviceId,
    });
    throw new HTTPException(409, { message: "AUTH_RETRY" });
  }
  const verifiedKeys = await assertDeviceProof(deviceProof, {
    purpose: "login",
    challenge: ch.challenge,
    expectedDeviceId,
    expectedKeys: expectedDeviceKeys(reusable?.device),
  });
  return { reusable, entries, verifiedKeys };
}

export async function persistLoginDevice(params: {
  c: Ctx;
  userId: string;
  deviceId: string;
  reusable: CookieDeviceEntry | undefined;
  entries: CookieDeviceEntry[];
  verifiedKeys: { signPublicKey: string; encryptPublicKey: string; keyFingerprint: string };
}) {
  const { c, userId, deviceId, reusable, entries, verifiedKeys } = params;
  if (!reusable?.device) return createPendingDevice({ c, userId, deviceId, verifiedKeys, entries });
  if (
    !reusable.device.signPublicKey &&
    !(await accounts(c).enrollDeviceKey(userId, reusable.device.id, verifiedKeys))
  ) {
    throw new HTTPException(409, { message: "DEVICE_APPROVAL_CONFLICT" });
  }
  promoteDeviceCookieToken(c, userId, reusable.token, entries);
  return reusable.device;
}
