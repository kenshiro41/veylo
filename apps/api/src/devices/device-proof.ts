import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { randomToken, tokenHash } from "@veylo/auth";
import {
  computeDeviceFingerprint,
  verifyDeviceGrantSignature,
  verifyDeviceProof,
} from "@veylo/crypto";
import { type ChallengePurpose } from "@veylo/db";
import { type DeviceKeyGrant, type DeviceProof, type DeviceProofPurpose } from "@veylo/shared";
import { type Ctx, accounts, cookie, cookieName } from "../context";

export async function issueChallenge(
  c: Ctx,
  purpose: ChallengePurpose,
  value: string,
  options: {
    userId: string | null;
    sessionId?: string | null;
    deviceId?: string;
    pendingOnly?: boolean;
  },
) {
  const raw = randomToken();
  const deviceId = options.deviceId ?? crypto.randomUUID();
  const entry = {
    id: await tokenHash(raw),
    challenge: value,
    purpose,
    userId: options.userId,
    sessionId: options.sessionId ?? null,
    deviceId,
    expiresAt: Date.now() + 300000,
  };
  if (options.pendingOnly) {
    const inserted = await accounts(c).addPendingChallenge(entry);
    if (!inserted) throw new HTTPException(409, { message: "DEVICE_APPROVAL_CONFLICT" });
  } else {
    await accounts(c).addChallenge(entry);
  }
  cookie(c, "challenge", raw, 300);
  return deviceId;
}

export async function consumeChallenge(c: Ctx, purpose: ChallengePurpose) {
  const raw = getCookie(c, cookieName(c, "challenge"));
  if (!raw) throw new HTTPException(400, { message: "CHALLENGE_MISSING" });
  const row = await accounts(c).consumeChallenge(await tokenHash(raw), purpose);
  cookie(c, "challenge", "", 0);
  if (!row) throw new HTTPException(400, { message: "CHALLENGE_EXPIRED" });
  return row;
}

export async function assertDeviceProof(
  proof: DeviceProof,
  params: {
    purpose: DeviceProofPurpose;
    challenge: string;
    expectedDeviceId: string;
    expectedKeys?: { signPublicKey: string; encryptPublicKey: string };
  },
) {
  if (proof.deviceId !== params.expectedDeviceId)
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  if (
    params.expectedKeys &&
    (proof.signPublicKey !== params.expectedKeys.signPublicKey ||
      proof.encryptPublicKey !== params.expectedKeys.encryptPublicKey)
  )
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  const valid = await verifyDeviceProof(proof.signPublicKey, proof.signature, {
    purpose: params.purpose,
    challenge: params.challenge,
    deviceId: proof.deviceId,
    signPublicKey: proof.signPublicKey,
    encryptPublicKey: proof.encryptPublicKey,
  });
  if (!valid) throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  const keyFingerprint = await computeDeviceFingerprint(
    proof.deviceId,
    proof.signPublicKey,
    proof.encryptPublicKey,
  );
  return {
    signPublicKey: proof.signPublicKey,
    encryptPublicKey: proof.encryptPublicKey,
    keyFingerprint,
  };
}

export async function findCookieDevice(c: Ctx) {
  const token = getCookie(c, cookieName(c, "device"));
  if (!token) return;
  const device = await accounts(c).deviceByTokenHash(await tokenHash(token));
  if (!device || device.status === "revoked" || device.status === "rejected") return;
  return device;
}

export function expectedDeviceKeys(device?: {
  signPublicKey: string | null;
  encryptPublicKey: string | null;
}) {
  if (!device?.signPublicKey || !device.encryptPublicKey) return;
  return { signPublicKey: device.signPublicKey, encryptPublicKey: device.encryptPublicKey };
}

export async function assertSignedGrant(params: {
  grant: DeviceKeyGrant;
  userId: string;
  targetDeviceId: string;
  targetSignPublicKey: string;
  targetEncryptPublicKey: string;
  approverPublicKey: string;
  expectedApproverDeviceId: string;
  expectedKind: "device" | "recovery";
  expectedAccessKeyVersion: number;
}) {
  const { grant } = params;
  if (
    grant.targetDeviceId !== params.targetDeviceId ||
    grant.approverDeviceId !== params.expectedApproverDeviceId ||
    grant.approverKind !== params.expectedKind ||
    grant.accessKeyVersion !== params.expectedAccessKeyVersion
  )
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  const ok = await verifyDeviceGrantSignature({
    grant,
    userId: params.userId,
    approverPublicKey: params.approverPublicKey,
    targetSignPublicKey: params.targetSignPublicKey,
    targetEncryptPublicKey: params.targetEncryptPublicKey,
  });
  if (!ok) throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
}
