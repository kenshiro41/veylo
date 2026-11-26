import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { randomToken } from "@veylo/auth";
import { deviceKeyGrantSchema, deviceProofSchema, requireValue } from "@veylo/shared";
import { type Ctx, accounts, currentSession, recent } from "../context";
import {
  assertDeviceProof,
  assertSignedGrant,
  consumeChallenge,
  expectedDeviceKeys,
  issueChallenge,
} from "./device-proof";

export async function grantOptions(c: Ctx) {
  recent(c);
  const { userId, id: sessionId, deviceId } = currentSession(c);
  const challenge = randomToken();
  await issueChallenge(c, "device-grant", challenge, { userId, sessionId, deviceId });
  return c.json({ challenge, deviceId });
}

export async function claimGrant(c: Ctx) {
  recent(c);
  const { userId, id: sessionId, deviceId } = currentSession(c);
  const ch = await consumeChallenge(c, "device-grant");
  if (ch.userId !== userId || ch.sessionId !== sessionId || ch.deviceId !== deviceId)
    throw new HTTPException(400);
  const { deviceProof } = z.object({ deviceProof: deviceProofSchema }).parse(await c.req.json());
  const db = accounts(c, true);
  const device = await db.deviceById(userId, deviceId);
  if (!device || device.status !== "approved")
    throw new HTTPException(403, { message: "DEVICE_APPROVAL_REQUIRED" });
  const expectedKeys = expectedDeviceKeys(device);
  if (!expectedKeys) throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  await assertDeviceProof(deviceProof, {
    purpose: "device-grant",
    challenge: ch.challenge,
    expectedDeviceId: deviceId,
    expectedKeys,
  });
  const grantData = await db.getDeviceGrant(userId, deviceId);
  if (!grantData) throw new HTTPException(404, { message: "GRANT_NOT_FOUND" });
  return c.json(grantData);
}

export async function selfGrant(c: Ctx) {
  recent(c);
  const { grant } = z.object({ grant: deviceKeyGrantSchema }).parse(await c.req.json());
  const { userId, deviceId } = currentSession(c);
  const db = accounts(c, true);
  const device = await db.deviceById(userId, deviceId);
  const account = requireValue(await db.account(userId));
  if (!device || device.status !== "approved")
    throw new HTTPException(403, { message: "DEVICE_APPROVAL_REQUIRED" });
  const expectedKeys = expectedDeviceKeys(device);
  if (!expectedKeys) throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  const expectedVersion = account.accessKeyVersion;
  if (grant.accessKeyVersion !== expectedVersion)
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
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
  if (!(await db.upsertSelfGrant(userId, deviceId, grant)))
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  return c.json({ ok: true });
}
