import { HTTPException } from "hono/http-exception";
import { type D1AccountRepository } from "@veylo/db";
import { type DeviceKeyGrant, type DeviceProof, requireValue } from "@veylo/shared";
import { assertDeviceProof, assertSignedGrant, expectedDeviceKeys } from "./device-proof";

export async function readDeviceGrant(
  db: D1AccountRepository,
  { userId, deviceId }: { userId: string; deviceId: string },
  deviceProof: DeviceProof,
  challenge: string,
) {
  const device = await db.deviceById(userId, deviceId);
  if (!device || device.status !== "approved") {
    throw new HTTPException(403, { message: "DEVICE_APPROVAL_REQUIRED" });
  }
  const expectedKeys = expectedDeviceKeys(device);
  if (!expectedKeys) throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  await assertDeviceProof(deviceProof, {
    purpose: "device-grant",
    challenge,
    expectedDeviceId: deviceId,
    expectedKeys,
  });
  const grantData = await db.getDeviceGrant(userId, deviceId);
  if (!grantData) throw new HTTPException(404, { message: "GRANT_NOT_FOUND" });
  return grantData;
}

export async function saveSelfGrant(
  db: D1AccountRepository,
  { userId, deviceId }: { userId: string; deviceId: string },
  grant: DeviceKeyGrant,
) {
  const device = await db.deviceById(userId, deviceId);
  const account = requireValue(await db.account(userId));
  if (!device || device.status !== "approved") {
    throw new HTTPException(403, { message: "DEVICE_APPROVAL_REQUIRED" });
  }
  const expectedKeys = expectedDeviceKeys(device);
  if (!expectedKeys) throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  const expectedVersion = account.accessKeyVersion;
  if (grant.accessKeyVersion !== expectedVersion) {
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  }
  const approverPublicKey =
    grant.approverKind === "recovery" ? account.recoveryPublicKey : expectedKeys.signPublicKey;
  if (!approverPublicKey) throw new HTTPException(409, { message: "RECOVERY_NOT_CONFIGURED" });
  await assertSignedGrant({
    grant,
    userId,
    targetDeviceId: deviceId,
    targetSignPublicKey: expectedKeys.signPublicKey,
    targetEncryptPublicKey: expectedKeys.encryptPublicKey,
    approverPublicKey,
    expectedApproverDeviceId: deviceId,
    expectedKind: grant.approverKind,
    expectedAccessKeyVersion: expectedVersion,
  });
  if (!(await db.upsertSelfGrant(userId, deviceId, grant))) {
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  }
}
