import { Hono } from "hono";
import { type Request as WorkerRequest } from "@cloudflare/workers-types";
declare const Request: typeof WorkerRequest;
import { verifyRecoverySignature } from "@veylo/crypto";
import { randomToken, REAUTH_LIFETIME } from "@veylo/auth";
import {
  type DeviceKeyGrant,
  deviceKeyGrantSchema,
  deviceProofSchema,
  deviceRecoveryTranscript,
  fingerprintSchema,
  idSchema,
  keyBundleSchema,
  recoveryPublicKeySchema,
  recoveryRegistrationTranscript,
  requireValue,
  signatureSchema,
} from "@veylo/shared";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { type AppEnv, type Ctx, accounts, currentSession, recent } from "./context";
import {
  assertDeviceProof,
  assertSignedGrant,
  consumeChallenge,
  expectedDeviceKeys,
  issueChallenge,
} from "./device-proof";
import { deviceRoomName, deviceRoomPath, notifyDeviceRoom } from "./device-room";
import { logOperation } from "./log-failure";

export const deviceRoutes = new Hono<AppEnv>();

const approveBodySchema = z.object({
  targetKeyFingerprint: fingerprintSchema.optional(),
  expectedAccessKeyVersion: z.number().int().positive().optional(),
  grant: deviceKeyGrantSchema.optional(),
});

const recoverVerifySchema = z.object({
  deviceProof: deviceProofSchema,
  recoverySignature: signatureSchema,
  revokeOtherDevices: z.boolean().default(false),
  grant: deviceKeyGrantSchema.optional(),
});

const registerRecoveryVerifySchema = z.object({
  recoveryPublicKey: recoveryPublicKeySchema,
  deviceProof: deviceProofSchema,
  recoverySignature: signatureSchema,
});

deviceRoutes.get("/api/devices", async (c) =>
  c.json(await accounts(c).listDevices(currentSession(c).userId)),
);

function deviceNotificationContext(c: Ctx) {
  return {
    appOrigin: c.env.APP_ORIGIN,
    correlationId: c.get("correlationId"),
  };
}

deviceRoutes.get("/api/devices/socket", async (c) => {
  if (c.req.header("Origin") !== c.env.APP_ORIGIN)
    throw new HTTPException(403, { message: "ORIGIN_REJECTED" });
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket")
    return c.json({ error: "WEBSOCKET_REQUIRED" }, 426);
  const session = currentSession(c);
  const role = c.get("approved") ? "approved" : "pending";
  const response = await c.env.PAGES.get(
    c.env.PAGES.idFromName(deviceRoomName(session.userId)),
  ).fetch(
    new Request(`https://page.internal${deviceRoomPath}`, {
      headers: {
        Upgrade: "websocket",
        "X-Veylo-Session": session.id,
        "X-Veylo-User": session.userId,
        "X-Veylo-Device": session.deviceId,
        "X-Veylo-Device-Role": role,
        "X-Veylo-Session-Expires": String(session.expiresAt),
      },
    }),
  );
  logOperation("ws_connect", null, {
    appOrigin: c.env.APP_ORIGIN,
    correlationId: c.get("correlationId"),
    status: response.status,
    durationMs: Date.now() - c.get("startedAt"),
    reconnect: c.req.query("reconnect") === "1",
  });
  const init = {
    status: response.status,
    headers: response.headers,
    webSocket: response.webSocket,
  };
  return new Response(response.body, init);
});

deviceRoutes.post("/api/devices/grant/options", async (c) => {
  const { userId, id: sessionId, deviceId } = currentSession(c);
  const challenge = randomToken();
  await issueChallenge(c, "device-grant", challenge, { userId, sessionId, deviceId });
  return c.json({ challenge, deviceId });
});

deviceRoutes.post("/api/devices/grant/claim", async (c) => {
  const { userId, id: sessionId, deviceId } = currentSession(c);
  const ch = await consumeChallenge(c, "device-grant");
  if (ch.userId !== userId || ch.sessionId !== sessionId || ch.deviceId !== deviceId)
    throw new HTTPException(400);
  const { deviceProof } = z.object({ deviceProof: deviceProofSchema }).parse(await c.req.json());
  const db = accounts(c);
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
});

deviceRoutes.post("/api/devices/grant/self", async (c) => {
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
});

deviceRoutes.post("/api/devices/recover/options", async (c) => {
  recent(c);
  const { userId, id: sessionId, deviceId } = currentSession(c);
  if (c.get("approved")) throw new HTTPException(409, { message: "DEVICE_APPROVAL_CONFLICT" });
  const account = requireValue(await accounts(c).account(userId));
  if (!account.recoveryPublicKey)
    throw new HTTPException(409, { message: "RECOVERY_NOT_CONFIGURED" });
  const challenge = randomToken();
  await issueChallenge(c, "device-recover", challenge, {
    userId,
    sessionId,
    deviceId,
    pendingOnly: true,
  });
  return c.json({ challenge, deviceId });
});

async function verifyRecoveryInputs(
  c: Ctx,
  ch: { challenge: string; userId: string | null; sessionId: string | null; deviceId: string },
  body: z.infer<typeof recoverVerifySchema>,
) {
  const { userId, id: sessionId, deviceId } = currentSession(c);
  if (ch.userId !== userId || ch.sessionId !== sessionId || ch.deviceId !== deviceId)
    throw new HTTPException(400);
  const db = accounts(c);
  const device = await db.deviceById(userId, deviceId);
  if (!device || device.status !== "pending")
    throw new HTTPException(409, { message: "DEVICE_APPROVAL_CONFLICT" });
  const verified = await assertDeviceProof(body.deviceProof, {
    purpose: "device-recover",
    challenge: ch.challenge,
    expectedDeviceId: deviceId,
    expectedKeys: expectedDeviceKeys(device),
  });
  const account = requireValue(await db.account(userId));
  if (!account.recoveryPublicKey)
    throw new HTTPException(409, { message: "RECOVERY_NOT_CONFIGURED" });
  const ok = await verifyRecoverySignature(
    account.recoveryPublicKey,
    body.recoverySignature,
    deviceRecoveryTranscript({
      challenge: ch.challenge,
      userId,
      deviceId,
      signPublicKey: verified.signPublicKey,
      encryptPublicKey: verified.encryptPublicKey,
      revokeOtherDevices: body.revokeOtherDevices,
    }),
  );
  if (!ok) throw new HTTPException(400, { message: "RECOVERY_KEY_INVALID" });
  return {
    device,
    verified,
    recoveryPublicKey: account.recoveryPublicKey,
    accessKeyVersion: account.accessKeyVersion,
  };
}

deviceRoutes.post("/api/devices/recover/verify", async (c) => {
  recent(c);
  const { userId, id: sessionId, deviceId } = currentSession(c);
  const ch = await consumeChallenge(c, "device-recover");
  const body = recoverVerifySchema.parse(await c.req.json());
  const { device, verified, recoveryPublicKey, accessKeyVersion } = await verifyRecoveryInputs(
    c,
    ch,
    body,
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
  const db = accounts(c);
  if (!device.signPublicKey && !(await db.enrollDeviceKey(userId, deviceId, verified)))
    throw new HTTPException(409, { message: "DEVICE_APPROVAL_CONFLICT" });
  const recovered = await db.recoverPendingDevice(userId, deviceId, {
    sessionId,
    recentFor: REAUTH_LIFETIME,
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
});

deviceRoutes.post("/api/account/recovery-key/options", async (c) => {
  recent(c);
  const { userId, id: sessionId, deviceId } = currentSession(c);
  const account = requireValue(await accounts(c).account(userId));
  if (account.recoveryPublicKey) throw new HTTPException(409, { message: "KEY_CONFLICT" });
  const challenge = randomToken();
  await issueChallenge(c, "register-recovery", challenge, { userId, sessionId, deviceId });
  return c.json({ challenge, deviceId });
});

deviceRoutes.post("/api/account/recovery-key/verify", async (c) => {
  recent(c);
  const { userId, id: sessionId, deviceId } = currentSession(c);
  const ch = await consumeChallenge(c, "register-recovery");
  if (ch.userId !== userId || ch.sessionId !== sessionId || ch.deviceId !== deviceId)
    throw new HTTPException(400);
  const body = registerRecoveryVerifySchema.parse(await c.req.json());
  const db = accounts(c, true);
  const device = await db.deviceById(userId, deviceId);
  if (!device || device.status !== "approved")
    throw new HTTPException(403, { message: "DEVICE_APPROVAL_REQUIRED" });
  const expectedKeys = expectedDeviceKeys(device);
  if (!expectedKeys) throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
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
  if (!(await db.setRecoveryPublicKey(userId, body.recoveryPublicKey)))
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  return c.json({ ok: true });
});

async function verifyApprovalGrant(
  c: Ctx,
  target: { id: string; signPublicKey: string; encryptPublicKey: string },
  grant: DeviceKeyGrant,
  currentAkv: number,
) {
  const { userId, deviceId: approverDeviceId } = currentSession(c);
  const approver = await accounts(c, true).deviceById(userId, approverDeviceId);
  if (!approver || approver.status !== "approved" || !approver.signPublicKey)
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  await assertSignedGrant({
    grant,
    userId,
    targetDeviceId: target.id,
    targetSignPublicKey: target.signPublicKey,
    targetEncryptPublicKey: target.encryptPublicKey,
    approverPublicKey: approver.signPublicKey,
    expectedApproverDeviceId: approverDeviceId,
    expectedKind: "device",
    expectedAccessKeyVersion: currentAkv,
  });
}

async function approveKeyEnrolledDevice(
  c: Ctx,
  target: {
    id: string;
    signPublicKey: string;
    encryptPublicKey: string;
    keyFingerprint: string;
  },
  body: z.infer<typeof approveBodySchema>,
  options: { currentAkv: number; requiresGrant: boolean },
) {
  const { userId, deviceId: approverDeviceId } = currentSession(c);
  if (!body.targetKeyFingerprint || (options.requiresGrant && !body.grant))
    throw new HTTPException(400, { message: "INVALID_REQUEST" });
  if (body.targetKeyFingerprint !== target.keyFingerprint)
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  if ((body.expectedAccessKeyVersion ?? options.currentAkv) !== options.currentAkv)
    throw new HTTPException(409, { message: "DEVICE_APPROVAL_CONFLICT" });
  if (body.grant) await verifyApprovalGrant(c, target, body.grant, options.currentAkv);
  return accounts(c, true).approveDevice(userId, target.id, {
    approverDeviceId,
    targetKeyFingerprint: target.keyFingerprint,
    expectedAccessKeyVersion: options.currentAkv,
    grant: body.grant,
  });
}

async function handleApprove(c: Ctx, targetId: string) {
  const { userId, deviceId: approverDeviceId } = currentSession(c);
  const body = approveBodySchema.parse(await c.req.json());
  const db = accounts(c, true);
  const target = await db.deviceById(userId, targetId);
  if (!target) throw new HTTPException(404);
  if (target.status !== "pending")
    throw new HTTPException(409, { message: "DEVICE_APPROVAL_CONFLICT" });
  const account = requireValue(await db.account(userId));
  const currentAkv = account.accessKeyVersion;
  const requiresGrant = Boolean(keyBundleSchema.parse(account.bundle).passkeyAccess);
  const ok =
    target.keyFingerprint && target.signPublicKey && target.encryptPublicKey
      ? await approveKeyEnrolledDevice(
          c,
          {
            id: target.id,
            signPublicKey: target.signPublicKey,
            encryptPublicKey: target.encryptPublicKey,
            keyFingerprint: target.keyFingerprint,
          },
          body,
          { currentAkv, requiresGrant },
        )
      : await db.approveDevice(userId, targetId, {
          approverDeviceId,
          targetKeyFingerprint: null,
          expectedAccessKeyVersion: body.expectedAccessKeyVersion ?? currentAkv,
        });
  if (!ok) throw new HTTPException(409, { message: "DEVICE_APPROVAL_CONFLICT" });
  c.executionCtx.waitUntil(
    notifyDeviceRoom(
      c.env,
      { userId, event: "approved", targetDeviceId: targetId },
      deviceNotificationContext(c),
    ),
  );
  return c.json({ ok: true });
}

deviceRoutes.post("/api/devices/:id/:action", async (c) => {
  recent(c);
  const id = idSchema.parse(c.req.param("id"));
  const action = z.enum(["approve", "reject", "revoke"]).parse(c.req.param("action"));
  const userId = currentSession(c).userId;
  if (action === "approve") return handleApprove(c, id);
  if (action === "reject") {
    if (!(await accounts(c, true).rejectDevice(userId, id))) throw new HTTPException(404);
    c.executionCtx.waitUntil(
      notifyDeviceRoom(
        c.env,
        { userId, event: "rejected", targetDeviceId: id },
        deviceNotificationContext(c),
      ),
    );
    return c.json({ ok: true });
  }
  if (!(await accounts(c, true).changeDevice(userId, id, "revoke"))) throw new HTTPException(404);
  c.executionCtx.waitUntil(
    notifyDeviceRoom(
      c.env,
      { userId, event: "revoked", targetDeviceId: id },
      deviceNotificationContext(c),
    ),
  );
  return c.json({ ok: true });
});
