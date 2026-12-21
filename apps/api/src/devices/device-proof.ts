import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { randomToken, tokenHash } from "@veylo/auth";
import {
  computeDeviceFingerprint,
  encode,
  verifyDeviceGrantSignature,
  verifyDeviceProof,
  verifyLegacyAuthentication,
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
  const lifetimeSeconds = 300;
  const entry = {
    id: await tokenHash(raw),
    challenge: value,
    purpose,
    userId: options.userId,
    sessionId: options.sessionId ?? null,
    deviceId,
    expiresAt: Date.now() + lifetimeSeconds * 1000,
  };
  if (options.pendingOnly) {
    const inserted = await accounts(c).addPendingChallenge(entry);
    if (!inserted) throw new HTTPException(409, { message: "DEVICE_APPROVAL_CONFLICT" });
  } else {
    await accounts(c).addChallenge(entry);
  }
  cookie(c, "challenge", raw, lifetimeSeconds);
  return { deviceId, expiresAt: entry.expiresAt };
}

export async function consumeChallenge(c: Ctx, purpose: ChallengePurpose) {
  const raw = getCookie(c, cookieName(c, "challenge"));
  if (!raw) throw new HTTPException(400, { message: "CHALLENGE_MISSING" });
  const row = await accounts(c).consumeChallenge(await tokenHash(raw), purpose);
  cookie(c, "challenge", "", 0);
  if (!row) throw new HTTPException(400, { message: "CHALLENGE_EXPIRED" });
  return row;
}

async function classicalFingerprint(proof: DeviceProof) {
  const transcript = JSON.stringify([
    "veylo",
    1,
    "device-binding",
    proof.deviceId,
    proof.signPublicKey,
    proof.encryptPublicKey,
  ]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(transcript));
  return encode(new Uint8Array(digest));
}

type ProofContext = {
  purpose: DeviceProofPurpose;
  challenge: string;
  expectedDeviceId: string;
  expectedKeys?: { signPublicKey: string; encryptPublicKey: string };
};
type SubmittedProof = DeviceProof & { stagedProof?: DeviceProof };
function registeredProof(proof: SubmittedProof, params: ProofContext) {
  // A lost migration response can leave both proofs on a login. Only the
  // registered key selects the proof. A failed signature is never retried.
  if (
    params.purpose === "login" &&
    proof.stagedProof &&
    proof.stagedProof.deviceId === proof.deviceId &&
    params.expectedKeys?.signPublicKey === proof.stagedProof.signPublicKey
  ) {
    return proof.stagedProof;
  }

  return proof;
}
export async function assertDeviceProof(submitted: SubmittedProof, params: ProofContext) {
  const proof = registeredProof(submitted, params);
  if (proof.deviceId !== params.expectedDeviceId) {
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  }
  if (
    params.expectedKeys &&
    (proof.signPublicKey !== params.expectedKeys.signPublicKey ||
      proof.encryptPublicKey !== params.expectedKeys.encryptPublicKey)
  ) {
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  }
  if (
    params.expectedKeys &&
    (params.purpose === "reauth" || params.purpose === "login") &&
    (await verifyLegacyAuthentication(proof, params.challenge, params.purpose))
  ) {
    // Session rotation compares the original base64url fingerprint before migration.
    return { ...params.expectedKeys, keyFingerprint: await classicalFingerprint(proof) };
  }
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
  ) {
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  }
  const ok = await verifyDeviceGrantSignature({
    grant,
    userId: params.userId,
    approverPublicKey: params.approverPublicKey,
    targetSignPublicKey: params.targetSignPublicKey,
    targetEncryptPublicKey: params.targetEncryptPublicKey,
  });
  if (!ok) throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
}
