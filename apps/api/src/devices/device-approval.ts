import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { type DeviceKeyGrant, requireValue } from "@veylo/shared";
import { approveBodySchema } from "@veylo/shared/requests";
import { type Ctx, accounts, currentSession } from "../context";
import { deviceNotificationContext } from "./device-notification";
import { assertSignedGrant } from "./device-proof";
import { notifyDeviceRoom } from "./device-room";

async function verifyApprovalGrant(
  c: Ctx,
  target: { id: string; signPublicKey: string; encryptPublicKey: string },
  grant: DeviceKeyGrant,
  currentAkv: number,
) {
  const { userId, deviceId: approverDeviceId } = currentSession(c);
  const approver = await accounts(c, true).deviceById(userId, approverDeviceId);
  if (!approver || approver.status !== "approved" || !approver.signPublicKey) {
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  }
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
  body: v.InferOutput<typeof approveBodySchema>,
  currentAkv: number,
) {
  const { userId, deviceId: approverDeviceId } = currentSession(c);
  if (body.targetKeyFingerprint !== target.keyFingerprint) {
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  }
  if ((body.expectedAccessKeyVersion ?? currentAkv) !== currentAkv) {
    throw new HTTPException(409, { message: "DEVICE_APPROVAL_CONFLICT" });
  }
  await verifyApprovalGrant(c, target, body.grant, currentAkv);
  return accounts(c, true).approveDevice(userId, target.id, {
    approverDeviceId,
    targetKeyFingerprint: target.keyFingerprint,
    expectedAccessKeyVersion: currentAkv,
    ...(body.renewApproval ? { renewApproval: true } : {}),
    grant: body.grant,
    ...(body.oob ? { oob: body.oob } : {}),
  });
}

export async function handleApprove(c: Ctx, targetId: string) {
  const { userId, deviceId } = currentSession(c);
  const body = v.parse(approveBodySchema, await c.req.json());
  const db = accounts(c, true);
  const target = await db.deviceById(userId, targetId);
  if (!target) throw new HTTPException(404);
  const expectedStatus = body.renewApproval ? "approved" : "pending";
  if (targetId === deviceId || target.status !== expectedStatus) {
    throw new HTTPException(409, { message: "DEVICE_APPROVAL_CONFLICT" });
  }
  if (!target.keyFingerprint || !target.signPublicKey || !target.encryptPublicKey) {
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  }
  const account = requireValue(await db.account(userId));
  const ok = await approveKeyEnrolledDevice(
    c,
    {
      id: target.id,
      signPublicKey: target.signPublicKey,
      encryptPublicKey: target.encryptPublicKey,
      keyFingerprint: target.keyFingerprint,
    },
    body,
    account.accessKeyVersion,
  );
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
