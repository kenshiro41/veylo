import { type Next } from "hono";
import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { tokenHash } from "@veylo/auth";
import { rejectRestoredAccount } from "../account/erasure";
import { type Ctx, accounts, cookieName } from "../context";
import { deviceName } from "../devices/device-name";
import { readDeviceTokens } from "./device-cookie";
import { requiresTurnstileAlways, verifyHumanClearance } from "./turnstile";

const pendingAllowedPaths = new Set([
  "/api/me",
  "/api/logout",
  "/api/devices/socket",
  "/api/devices/approval/options",
  "/api/devices/approval/register",
  "/api/devices/approval/cancel",
  "/api/devices/recover/options",
  "/api/devices/recover/verify",
]);

async function isRevokedCookieDevice(c: Ctx) {
  const token = readDeviceTokens(c)[0];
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
  if (row.device.status === "rejected") {
    throw new HTTPException(401, { message: "SESSION_EXPIRED" });
  }
  await rejectRestoredAccount(c, row.session.userId);
  c.set("session", row.session);
  c.set("device", row.device);
  const name = deviceName(c.req.header("User-Agent"));
  if (name && name !== row.device.name) {
    await accounts(c).updateDeviceName(row.session.userId, row.device.id, name);
  }
  c.set("approved", row.device.status === "approved");
  if (row.device.status !== "approved" && !pendingAllowedPaths.has(c.req.path)) {
    throw new HTTPException(403, { message: "DEVICE_APPROVAL_REQUIRED" });
  }
}

export async function authenticateRequest(c: Ctx, next: Next) {
  if (requiresTurnstileAlways(c.req.path)) {
    const denied = await verifyHumanClearance(c);
    if (denied) return denied;
    return next();
  }
  const value = getCookie(c, cookieName(c, "session"));
  if (!value) {
    if (c.req.path === "/api/me" || c.req.path === "/api/session/activity") {
      throw new HTTPException(401, { message: "AUTH_REQUIRED" });
    }
    const denied = await verifyHumanClearance(c);
    if (denied) return denied;
    throw new HTTPException(401, { message: "AUTH_REQUIRED" });
  }
  await authenticateSession(c, value);
  await next();
}
