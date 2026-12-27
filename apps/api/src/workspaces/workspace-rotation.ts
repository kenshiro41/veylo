import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { randomToken } from "@veylo/auth";
import {
  encode,
  keyHistoryDigestMatches,
  verifyWorkspaceCheckpoint,
  verifyRecoverySignature,
  verifyWorkspaceGrantSet,
  verifyWorkspaceTransition,
  verifyOwnerResetTransition,
  workspaceCheckpointDigest,
} from "@veylo/crypto";
import { type D1AccountRepository } from "@veylo/db";
import { idSchema, ownerRecoveryTranscript } from "@veylo/shared";
import { keyHistoryGenerationParamSchema } from "@veylo/shared/key-history";
import {
  type WorkspaceRotateBody,
  workspaceGrantClaimSchema,
  workspaceRotateSchema,
} from "@veylo/shared/requests";
import { type Ctx, accounts, currentSession, recent } from "../context";
import {
  assertDeviceProof,
  consumeChallenge,
  expectedDeviceKeys,
  issueChallenge,
} from "../devices/device-proof";
import { requireWorkspaceOwner } from "./workspace-access";
import { notifyWorkspace } from "./workspace-notification";

async function rotationRequestDigest(workspaceId: string, body: WorkspaceRotateBody) {
  const payload = JSON.stringify([workspaceId, body]);
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload)),
  );
  return encode(digest);
}

async function assertApprovedDeviceKeys(db: D1AccountRepository, userId: string, deviceId: string) {
  const device = await db.deviceById(userId, deviceId);
  if (!device || device.status !== "approved") {
    throw new HTTPException(403, { message: "DEVICE_APPROVAL_REQUIRED" });
  }
  const keys = expectedDeviceKeys(device);
  if (!keys || !device.keyFingerprint) {
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  }
  return { ...keys, keyFingerprint: device.keyFingerprint };
}

async function assertValidRotationCheckpoint(
  db: D1AccountRepository,
  workspaceId: string,
  params: { userId: string; deviceId: string; body: WorkspaceRotateBody },
) {
  const { userId, deviceId, body } = params;
  const scopeMatches =
    body.history.vaultId === workspaceId &&
    body.checkpoint.workspaceId === workspaceId &&
    body.checkpoint.ownerId === userId &&
    body.checkpoint.ownerDeviceId === deviceId;
  if (!scopeMatches) throw new HTTPException(400, { message: "INVALID_WORKSPACE_KEY" });
  const deviceKeys = await assertApprovedDeviceKeys(db, userId, deviceId);
  if (
    deviceKeys.signPublicKey !== body.checkpoint.ownerSignPublicKey ||
    deviceKeys.encryptPublicKey !== body.checkpoint.ownerEncryptPublicKey ||
    deviceKeys.keyFingerprint !== body.checkpoint.ownerKeyFingerprint
  ) {
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  }
  if (
    !(await verifyWorkspaceCheckpoint(body.checkpoint)) ||
    !(await verifyWorkspaceGrantSet(body.checkpoint, body.grants))
  ) {
    throw new HTTPException(400, { message: "INVALID_WORKSPACE_CHECKPOINT" });
  }
}

export async function listWorkspaceRecipientsHandler(c: Ctx) {
  const id = v.parse(idSchema, c.req.param("id"));
  const userId = await requireWorkspaceOwner(c, id);
  return c.json(await accounts(c).listWorkspaceRecipients(userId, id));
}

export async function rotateWorkspaceHandler(c: Ctx) {
  recent(c);
  const id = v.parse(idSchema, c.req.param("id"));
  const { userId, deviceId } = currentSession(c);
  const body = v.parse(workspaceRotateSchema, await c.req.json());
  await requireWorkspaceOwner(c, id);
  const db = accounts(c);
  if (!(await keyHistoryDigestMatches(body.history))) {
    throw new HTTPException(400, { message: "INVALID_WORKSPACE_KEY" });
  }
  await assertValidRotationCheckpoint(db, id, { userId, deviceId, body });
  const previous =
    body.baseVersion > 1 ? await db.workspaceCheckpointAt(userId, id, body.baseVersion) : undefined;
  if (body.checkpoint.ownerReset) {
    if (
      !previous ||
      !body.recovery ||
      !(await verifyOwnerResetTransition(previous, body.checkpoint))
    ) {
      throw new HTTPException(409, { message: "KEY_CONFLICT" });
    }
  } else if (
    previous
      ? !(await verifyWorkspaceTransition(previous, body.checkpoint))
      : body.checkpoint.migrationSignature ||
        body.checkpoint.admission ||
        typeof body.checkpoint.previousCheckpointDigest === "string" ||
        body.checkpoint.retiredDeviceIds?.length
  ) {
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  }
  const recovery = await verifyRotationRecovery(c, db, userId, body);
  const requestDigest = await rotationRequestDigest(id, body);
  const outcome = await accounts(c, true).rotateWorkspaceMembers(userId, id, {
    ...body,
    recovery,
    requestDigest,
    checkpointDigest: await workspaceCheckpointDigest(body.checkpoint),
  });
  if (outcome === "conflict") throw new HTTPException(409, { message: "KEY_CONFLICT" });
  if (outcome === "committed") {
    c.executionCtx.waitUntil(Promise.all([notifyWorkspace(c, id, true), notifyWorkspace(c)]));
  }
  return c.json({ ok: true, replayed: outcome === "replayed" });
}

export async function workspaceCheckpointHandler(c: Ctx) {
  const id = v.parse(idSchema, c.req.param("id"));
  const generation = v.parse(keyHistoryGenerationParamSchema, c.req.param("generation"));
  const checkpoint = await accounts(c).workspaceCheckpointAt(
    currentSession(c).userId,
    id,
    generation,
  );
  if (!checkpoint) throw new HTTPException(404);
  return c.json(checkpoint);
}

export async function workspaceGrantOptionsHandler(c: Ctx) {
  const id = v.parse(idSchema, c.req.param("id"));
  const { userId, id: sessionId, deviceId } = currentSession(c);
  const vault = await accounts(c).vault(userId, id);
  if (!vault || vault.kind !== "workspace" || vault.deleted) throw new HTTPException(404);
  const challenge = randomToken();
  await issueChallenge(c, "workspace-grant", challenge, { userId, sessionId, deviceId });
  return c.json({ challenge, deviceId });
}

export async function claimWorkspaceGrantHandler(c: Ctx) {
  const id = v.parse(idSchema, c.req.param("id"));
  const { userId, id: sessionId, deviceId } = currentSession(c);
  const ch = await consumeChallenge(c, "workspace-grant");
  if (ch.userId !== userId || ch.sessionId !== sessionId || ch.deviceId !== deviceId) {
    throw new HTTPException(400);
  }
  const { deviceProof } = v.parse(workspaceGrantClaimSchema, await c.req.json());
  const db = accounts(c);
  const expectedKeys = await assertApprovedDeviceKeys(db, userId, deviceId);
  await assertDeviceProof(deviceProof, {
    purpose: "workspace-grant",
    challenge: ch.challenge,
    expectedDeviceId: deviceId,
    expectedKeys,
  });
  const grant = await db.claimWorkspaceKeyGrant(userId, deviceId, id);
  if (!grant) throw new HTTPException(404, { message: "GRANT_NOT_FOUND" });
  return c.json({ grant });
}
async function verifyRotationRecovery(
  c: Ctx,
  db: D1AccountRepository,
  userId: string,
  body: WorkspaceRotateBody,
) {
  if (body.recovery) {
    if (c.env.RECOVERY_MANAGEMENT !== "review") throw new HTTPException(404);
    const { wrap, signature } = body.recovery;
    const account = await db.account(userId);
    if (account && wrap.recoveryVersion !== (account.bundle.passkeyAccess?.recoveryVersion ?? 1)) {
      throw new HTTPException(409, { message: "KEY_CONFLICT" });
    }
    const publicKey = account?.recoveryPublicKey;
    if (
      !publicKey ||
      !(await verifyRecoverySignature(publicKey, signature, ownerRecoveryTranscript(userId, wrap)))
    ) {
      throw new HTTPException(400, { message: "RECOVERY_KEY_INVALID" });
    }
    return { wrap, publicKey };
  }
}
