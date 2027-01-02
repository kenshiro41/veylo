import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { randomToken, REAUTH_LIFETIME } from "@veylo/auth";
import { verifyLegacyRecoverySignature, verifyRecoverySignature } from "@veylo/crypto";
import {
  deviceRecoveryTranscript,
  PQ_REVIEW,
  recoveryRegistrationTranscript,
  requireValue,
} from "@veylo/shared";
import { recoverVerifySchema, registerRecoveryVerifySchema } from "@veylo/shared/requests";
import {
  assertAuthNotThrottled,
  authFailureKey,
  reserveAuthAttempts,
  resetAuthFailures,
} from "../auth/auth-rate-limit";
import { type Ctx, accounts, currentSession, recent } from "../context";
import { deviceNotificationContext } from "./device-notification";
import {
  assertDeviceProof,
  assertSignedGrant,
  consumeChallenge,
  expectedDeviceKeys,
  issueChallenge,
} from "./device-proof";
import { notifyDeviceRoom } from "./device-room";

export async function recoverOptions(c: Ctx) {
  recent(c);
  const { userId, id: sessionId, deviceId } = currentSession(c);
  if (c.get("approved")) throw new HTTPException(409, { message: "DEVICE_APPROVAL_CONFLICT" });
  const account = requireValue(await accounts(c).account(userId));
  if (!account.recoveryPublicKey) {
    throw new HTTPException(409, { message: "RECOVERY_NOT_CONFIGURED" });
  }
  if (account.minDeviceSuite !== 1 && account.minDeviceSuite !== 2) {
    throw new HTTPException(409, { message: "CLIENT_UPDATE_REQUIRED" });
  }
  if (account.minDeviceSuite === 2 && !PQ_REVIEW) {
    throw new HTTPException(409, { message: "CLIENT_UPDATE_REQUIRED" });
  }
  const recoverySuite =
    account.minDeviceSuite === 1 && /^[A-Za-z0-9_-]{43}$/.test(account.recoveryPublicKey) ? 1 : 2;
  await assertAuthNotThrottled(c, [await authFailureKey("device_recover", userId)]);
  const challenge = randomToken();
  await issueChallenge(c, "device-recover", challenge, {
    userId,
    sessionId,
    deviceId,
    pendingOnly: true,
  });
  return c.json({ challenge, deviceId, minimumSuite: account.minDeviceSuite, recoverySuite });
}

async function verifyRecoveryInputs(
  c: Ctx,
  ch: { challenge: string; userId: string | null; sessionId: string | null; deviceId: string },
  body: v.InferOutput<typeof recoverVerifySchema>,
  rateLimitKey: string,
) {
  const { userId, id: sessionId, deviceId } = currentSession(c);
  if (ch.userId !== userId || ch.sessionId !== sessionId || ch.deviceId !== deviceId) {
    throw new HTTPException(400);
  }
  const db = accounts(c);
  const device = await db.deviceById(userId, deviceId);
  if (!device || device.status !== "pending") {
    throw new HTTPException(409, { message: "DEVICE_APPROVAL_CONFLICT" });
  }
  const account = requireValue(await db.account(userId));
  if (!account.recoveryPublicKey) {
    throw new HTTPException(409, { message: "RECOVERY_NOT_CONFIGURED" });
  }
  await reserveAuthAttempts(c, [{ keyHash: rateLimitKey, userId, scope: "device_recover" }]);
  const verified = await assertDeviceProof(body.deviceProof, {
    purpose: "device-recover",
    challenge: ch.challenge,
    expectedDeviceId: deviceId,
    expectedKeys: expectedDeviceKeys(device),
  });
  const transcript = deviceRecoveryTranscript({
    challenge: ch.challenge,
    userId,
    deviceId,
    signPublicKey: verified.signPublicKey,
    encryptPublicKey: verified.encryptPublicKey,
    revokeOtherDevices: body.revokeOtherDevices,
  });
  if (account.minDeviceSuite !== 1 && account.minDeviceSuite !== 2) {
    throw new HTTPException(409, { message: "CLIENT_UPDATE_REQUIRED" });
  }
  if (account.minDeviceSuite === 2 && !PQ_REVIEW) {
    throw new HTTPException(409, { message: "CLIENT_UPDATE_REQUIRED" });
  }
  const storedLegacyRoot = /^[A-Za-z0-9_-]{43}$/.test(account.recoveryPublicKey);
  const ok =
    account.minDeviceSuite === 1 && storedLegacyRoot
      ? await verifyLegacyRecoverySignature(
          account.recoveryPublicKey,
          body.recoverySignature,
          transcript,
        )
      : await verifyRecoverySignature(
          account.recoveryPublicKey,
          body.recoverySignature,
          transcript,
        );
  if (!ok) throw new HTTPException(400, { message: "RECOVERY_KEY_INVALID" });
  return {
    enrollment: device.signPublicKey ? undefined : verified,
    verified,
    recoveryPublicKey: account.recoveryPublicKey,
    accessKeyVersion: account.accessKeyVersion,
  };
}

export async function recoverVerify(c: Ctx) {
  recent(c);
  const { userId, id: sessionId, deviceId } = currentSession(c);
  const rateLimitKey = await authFailureKey("device_recover", userId);
  await assertAuthNotThrottled(c, [rateLimitKey]);
  const ch = await consumeChallenge(c, "device-recover");
  const body = v.parse(recoverVerifySchema, await c.req.json());
  const { enrollment, verified, recoveryPublicKey, accessKeyVersion } = await verifyRecoveryInputs(
    c,
    ch,
    body,
    rateLimitKey,
  );
  if (body.grant) {
    await assertSignedGrant({
      grant: body.grant,
      userId,
      targetDeviceId: deviceId,
      targetSignPublicKey: verified.signPublicKey,
      targetEncryptPublicKey: verified.encryptPublicKey,
      approverPublicKey: recoveryPublicKey,
      expectedApproverDeviceId: deviceId,
      expectedKind: "recovery",
      expectedAccessKeyVersion: accessKeyVersion,
    });
  }
  await resetAuthFailures(c, [rateLimitKey]);
  const db = accounts(c);
  const recovered = await db.recoverPendingDevice(userId, deviceId, {
    sessionId,
    enrollment,
    recentFor: REAUTH_LIFETIME,
    expectedAccessKeyVersion: accessKeyVersion,
    revokeOtherDevices: body.revokeOtherDevices,
    grant: body.grant,
  });
  if (!recovered) throw new HTTPException(409, { message: "DEVICE_APPROVAL_CONFLICT" });
  c.executionCtx.waitUntil(
    notifyDeviceRoom(
      c.env,
      {
        userId,
        event: "recovered",
        targetDeviceId: deviceId,
        revokeOtherDevices: body.revokeOtherDevices,
      },
      deviceNotificationContext(c),
    ),
  );
  return c.json({ approved: true, revokedOtherDevices: body.revokeOtherDevices });
}

export async function recoveryKeyOptions(c: Ctx) {
  recent(c);
  const { userId, id: sessionId, deviceId } = currentSession(c);
  const account = requireValue(await accounts(c).account(userId));
  if (account.recoveryPublicKey) throw new HTTPException(409, { message: "KEY_CONFLICT" });
  await assertAuthNotThrottled(c, [await authFailureKey("recovery_key_register", userId)]);
  const challenge = randomToken();
  await issueChallenge(c, "register-recovery", challenge, { userId, sessionId, deviceId });
  return c.json({ challenge, deviceId });
}

export async function recoveryKeyVerify(c: Ctx) {
  recent(c);
  const { userId, id: sessionId, deviceId } = currentSession(c);
  const rateLimitKey = await authFailureKey("recovery_key_register", userId);
  await assertAuthNotThrottled(c, [rateLimitKey]);
  const ch = await consumeChallenge(c, "register-recovery");
  if (ch.userId !== userId || ch.sessionId !== sessionId || ch.deviceId !== deviceId) {
    throw new HTTPException(400);
  }
  const body = v.parse(registerRecoveryVerifySchema, await c.req.json());
  const db = accounts(c, true);
  const device = await db.deviceById(userId, deviceId);
  if (!device || device.status !== "approved") {
    throw new HTTPException(403, { message: "DEVICE_APPROVAL_REQUIRED" });
  }
  const expectedKeys = expectedDeviceKeys(device);
  if (!expectedKeys) throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  await reserveAuthAttempts(c, [{ keyHash: rateLimitKey, userId, scope: "recovery_key_register" }]);
  await assertDeviceProof(body.deviceProof, {
    purpose: "register-recovery",
    challenge: ch.challenge,
    expectedDeviceId: deviceId,
    expectedKeys,
  });
  const ok = await verifyRecoverySignature(
    body.recoveryPublicKey,
    body.recoverySignature,
    recoveryRegistrationTranscript({
      challenge: ch.challenge,
      userId,
      deviceId,
      recoveryPublicKey: body.recoveryPublicKey,
    }),
  );
  if (!ok) throw new HTTPException(400, { message: "RECOVERY_KEY_INVALID" });
  await resetAuthFailures(c, [rateLimitKey]);
  if (!(await db.setRecoveryPublicKey(userId, body.recoveryPublicKey))) {
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  }
  return c.json({ ok: true });
}
