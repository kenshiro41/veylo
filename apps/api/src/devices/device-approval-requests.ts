import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { randomToken } from "@veylo/auth";
import {
  approvalBytesSchema,
  approvalCancellationChallenge,
  approvalRegistrationChallenge,
  type DeviceProof,
  oobApprovalCancellationSchema,
  oobApprovalRegistrationSchema,
} from "@veylo/shared";
import { type Ctx, accounts, currentSession } from "../context";
import { notifyPush } from "../push/push";
import {
  assertDeviceProof,
  consumeChallenge,
  expectedDeviceKeys,
  issueChallenge,
} from "./device-proof";

const purpose = "device-approval-request";

export async function approvalOptions(c: Ctx) {
  const session = currentSession(c);
  const challenge = randomToken();
  await issueChallenge(c, purpose, challenge, {
    userId: session.userId,
    sessionId: session.id,
    deviceId: session.deviceId,
    pendingOnly: !c.get("approved"),
  });
  return c.json({
    challenge,
    deviceId: session.deviceId,
    previousRequestId: await accounts(c).currentApprovalRequestId(session),
  });
}

async function verifyRequestProof(
  c: Ctx,
  proof: DeviceProof,
  transcript: (challenge: string) => string,
) {
  const session = currentSession(c);
  const challenge = await consumeChallenge(c, purpose);
  if (
    challenge.userId !== session.userId ||
    challenge.sessionId !== session.id ||
    challenge.deviceId !== session.deviceId
  ) {
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  }
  const expectedKeys = expectedDeviceKeys(c.get("device"));
  if (!expectedKeys) throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  return assertDeviceProof(proof, {
    purpose,
    challenge: transcript(challenge.challenge),
    expectedDeviceId: session.deviceId,
    expectedKeys,
  });
}

export async function registerApproval(c: Ctx) {
  const body = v.parse(oobApprovalRegistrationSchema, await c.req.json());
  const proof = await verifyRequestProof(c, body.deviceProof, (challenge) =>
    approvalRegistrationChallenge(challenge, body),
  );
  if (
    proof.keyFingerprint !== body.request.targetFingerprint ||
    proof.signPublicKey !== body.request.targetSignPublicKey ||
    proof.encryptPublicKey !== body.request.targetEncryptPublicKey
  ) {
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  }
  if (!(await accounts(c).registerApprovalRequest(currentSession(c), body))) {
    throw new HTTPException(409, { message: "DEVICE_APPROVAL_CONFLICT" });
  }
  notifyPush(c);
  return c.json({ ok: true });
}

export async function cancelApproval(c: Ctx) {
  const body = v.parse(oobApprovalCancellationSchema, await c.req.json());
  await verifyRequestProof(c, body.deviceProof, (challenge) =>
    approvalCancellationChallenge(challenge, body.requestId),
  );
  if (!(await accounts(c).cancelApprovalRequest(currentSession(c), body.requestId))) {
    throw new HTTPException(409, { message: "DEVICE_APPROVAL_CONFLICT" });
  }
  return c.json({ ok: true });
}

export async function readApproval(c: Ctx) {
  const requestId = v.parse(approvalBytesSchema, c.req.param("requestId"));
  const row = await accounts(c).approvalRequest(currentSession(c).userId, requestId);
  if (!row) throw new HTTPException(404);
  return c.json(row);
}

export async function readApprovalReceipt(c: Ctx) {
  const requestId = v.parse(approvalBytesSchema, c.req.param("requestId"));
  const row = await accounts(c).approvalReceipt(currentSession(c), requestId);
  if (!row?.receipt) throw new HTTPException(404);
  return c.json(row.receipt);
}
