import * as v from "valibot";
import {
  type KeyBundle,
  type Workspace,
  type WorkspaceCheckpoint,
  type WorkspaceCheckpointBody,
  type WorkspaceKeyGrant,
  type WorkspaceGrantPayload,
  type WorkspaceRecipientDevice,
  WORKSPACE_GRANT_SUITE,
  historicalCheckpointSchema,
  fingerprintSchema,
  idSchema,
  requireValue,
  workspaceCheckpointBodySchema,
  workspaceCheckpointSchema,
  workspaceCheckpointTranscript,
  workspaceGrantAAD,
  workspaceGrantSignTranscript,
  workspaceKeyGrantSchema,
} from "@veylo/shared";
import {
  computeDeviceFingerprint,
  type DeviceKeyPair,
  signTranscript,
  verifyDeviceSignature,
} from "./device-keys";
import { prepareGrant, openGrantSource, deriveGrantAesKey } from "./grant-key";
import { verifyClassical } from "./legacy-auth";
import { aes, encode, encoder, open, random, seal, type Unlocked } from "./primitives";
import {
  decryptWorkspaceName,
  encryptWorkspaceName,
  previousWorkspaceNameKeys,
  workspaceKeyBytes,
  rotateWorkspaceHistory,
  wrapWorkspaceKey,
} from "./workspaces";

const WORKSPACE_GRANT_SALT = "veylo:workspace-grant:1";
const WORKSPACE_VERIFY_PREFIX = "wsverify1";

function checkpointBodyFromSigned(checkpoint: WorkspaceCheckpoint): WorkspaceCheckpointBody {
  const { signature: _sig, ...body } = checkpoint;
  return v.parse(workspaceCheckpointBodySchema, body);
}

export async function workspaceCheckpointDigest(body: WorkspaceCheckpointBody): Promise<string> {
  const transcript = workspaceCheckpointTranscript(body);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(transcript)));
  return v.parse(fingerprintSchema, encode(digest));
}

export async function signWorkspaceCheckpoint(
  signPrivateKey: CryptoKey,
  body: WorkspaceCheckpointBody,
): Promise<WorkspaceCheckpoint> {
  const parsed = v.parse(workspaceCheckpointBodySchema, body);
  const signature = await signTranscript(signPrivateKey, workspaceCheckpointTranscript(parsed));
  return v.parse(workspaceCheckpointSchema, { ...parsed, signature });
}

function hasUniqueMembersAndMatchingRecipients(body: WorkspaceCheckpointBody): boolean {
  const members = new Map<string, (typeof body.members)[number]>();
  for (const member of body.members) {
    if (members.has(member.membershipId)) return false;
    members.set(member.membershipId, member);
  }
  const seenDevices = new Set<string>();
  for (const recipient of body.recipients) {
    if (seenDevices.has(recipient.deviceId)) return false;
    seenDevices.add(recipient.deviceId);
    const member = members.get(recipient.membershipId);
    if (!member || member.userId !== recipient.userId || member.role !== recipient.role) {
      return false;
    }
  }
  return true;
}

export async function verifyHistoricalCheckpoint(checkpoint: WorkspaceCheckpoint) {
  if (checkpoint.suite === WORKSPACE_GRANT_SUITE) return verifyWorkspaceCheckpoint(checkpoint);
  const parsed = v.safeParse(historicalCheckpointSchema, checkpoint);
  if (!parsed.success || !hasUniqueMembersAndMatchingRecipients(parsed.output)) return false;
  const prior = parsed.output;
  try {
    for (const r of [
      ...prior.recipients,
      {
        deviceId: prior.ownerDeviceId,
        signPublicKey: prior.ownerSignPublicKey,
        encryptPublicKey: prior.ownerEncryptPublicKey,
        keyFingerprint: prior.ownerKeyFingerprint,
      },
    ]) {
      const binding = JSON.stringify([
        "veylo",
        1,
        "device-binding",
        r.deviceId,
        r.signPublicKey,
        r.encryptPublicKey,
      ]);
      if (
        encode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(binding)))) !==
        r.keyFingerprint
      ) {
        return false;
      }
    }
    return await verifyClassical(
      prior.ownerSignPublicKey,
      prior.signature,
      workspaceCheckpointTranscript(prior),
      false,
    );
  } catch {
    return false;
  }
}

export async function verifyWorkspaceCheckpoint(checkpoint: WorkspaceCheckpoint): Promise<boolean> {
  const parsed = v.safeParse(workspaceCheckpointSchema, checkpoint);
  if (!parsed.success) return false;
  const body = checkpointBodyFromSigned(parsed.output);
  if (!hasUniqueMembersAndMatchingRecipients(body)) return false;
  if (
    body.ownerKeyFingerprint !==
    (await computeDeviceFingerprint(
      body.ownerDeviceId,
      body.ownerSignPublicKey,
      body.ownerEncryptPublicKey,
    ))
  ) {
    return false;
  }
  for (const r of body.recipients) {
    const fingerprint = await computeDeviceFingerprint(
      r.deviceId,
      r.signPublicKey,
      r.encryptPublicKey,
    );
    if (fingerprint !== r.keyFingerprint) return false;
  }
  return verifyDeviceSignature(
    parsed.output.ownerSignPublicKey,
    parsed.output.signature,
    workspaceCheckpointTranscript(body),
  );
}

export async function rotateWorkspaceForMembers(
  bundle: KeyBundle,
  keys: Unlocked,
  workspace: Workspace,
) {
  const version = workspace.keyVersion ?? 1;
  if (!Number.isSafeInteger(version + 1)) throw new Error("ワークスペースの鍵世代が不正です");
  const previous = await workspaceKeyBytes(keys, bundle, workspace);
  const next = random();
  try {
    const name = await decryptWorkspaceName(
      requireValue(keys.get(workspace.id)),
      workspace,
      previousWorkspaceNameKeys(keys, bundle, workspace),
    );
    const key = await aes(next);
    const history = await rotateWorkspaceHistory(workspace, version, previous, key);
    return {
      nextWorkspace: {
        ...workspace,
        keyVersion: version + 1,
        history,
        metadata: await encryptWorkspaceName(key, workspace.id, name),
        access: await wrapWorkspaceKey(bundle, keys, workspace.id, next, history),
      },
      currentKeyBytes: next,
    };
  } catch (error) {
    next.fill(0);
    throw error;
  } finally {
    previous.fill(0);
  }
}

export async function createWorkspaceKeyGrants(params: {
  workspaceKeyBytes: Uint8Array;
  checkpoint: WorkspaceCheckpoint;
  approverDevice: DeviceKeyPair;
  recipients: WorkspaceRecipientDevice[];
  createdAt?: number;
}): Promise<WorkspaceKeyGrant[]> {
  const { workspaceKeyBytes: keyBytes, checkpoint, approverDevice, recipients } = params;
  if (keyBytes.length !== 32) throw new Error("ワークスペースの鍵が不正です");
  const createdAt = params.createdAt ?? Date.now();
  const checkpointBody = checkpointBodyFromSigned(checkpoint);
  const checkpointDigest = await workspaceCheckpointDigest(checkpointBody);
  const grants: WorkspaceKeyGrant[] = [];
  for (const recipient of recipients) {
    const ephemeral = await prepareGrant(recipient.encryptPublicKey);
    const base = {
      id: crypto.randomUUID(),
      suite: WORKSPACE_GRANT_SUITE,
      workspaceId: checkpoint.workspaceId,
      keyVersion: checkpoint.keyVersion,
      historyDigest: checkpoint.historyDigest,
      membershipId: recipient.membershipId,
      targetUserId: recipient.userId,
      targetDeviceId: recipient.deviceId,
      targetKeyFingerprint: recipient.keyFingerprint,
      approverDeviceId: approverDevice.deviceId,
      approverSignPublicKey: approverDevice.signPublicKey,
      approverKeyFingerprint: approverDevice.fingerprint,
      ephemeralPublicKey: ephemeral.publicKey,
    };
    const aad = workspaceGrantAAD({ ...base, checkpointDigest });
    const aesKey = await deriveGrantAesKey(ephemeral.source, aad, WORKSPACE_GRANT_SALT);
    const wrappedKey = await seal(aesKey, keyBytes, aad);
    const signature = await signTranscript(
      approverDevice.signPrivateKey,
      workspaceGrantSignTranscript({ ...base, wrappedKey, createdAt }, checkpointDigest),
    );
    grants.push(
      v.parse(workspaceKeyGrantSchema, { ...base, wrappedKey, checkpoint, signature, createdAt }),
    );
  }
  return grants;
}

function assertGrantMatchesRecipient(
  grant: WorkspaceKeyGrant,
  targetUserId: string,
  targetDevice: DeviceKeyPair,
) {
  if (
    grant.targetUserId !== targetUserId ||
    grant.targetDeviceId !== targetDevice.deviceId ||
    grant.targetKeyFingerprint !== targetDevice.fingerprint
  ) {
    throw new Error("この端末向けのワークスペース鍵配布データではありません");
  }
}

function grantMatchesCheckpoint(grant: WorkspaceKeyGrant) {
  const { checkpoint } = grant;
  const headerMatches =
    grant.workspaceId === checkpoint.workspaceId &&
    grant.keyVersion === checkpoint.keyVersion &&
    grant.historyDigest === checkpoint.historyDigest;
  const approverMatches =
    grant.approverDeviceId === checkpoint.ownerDeviceId &&
    grant.approverSignPublicKey === checkpoint.ownerSignPublicKey &&
    grant.approverKeyFingerprint === checkpoint.ownerKeyFingerprint;
  return headerMatches && approverMatches;
}

function assertGrantMatchesRecipientAndOwner(params: {
  grant: WorkspaceKeyGrant;
  targetUserId: string;
  targetDevice: DeviceKeyPair;
  pinnedOwnerKeyFingerprint: string;
}) {
  assertGrantMatchesRecipient(params.grant, params.targetUserId, params.targetDevice);
  if (!grantMatchesCheckpoint(params.grant)) {
    throw new Error("ワークスペース鍵配布のチェックポイントが一致しません");
  }
  if (params.grant.approverKeyFingerprint !== params.pinnedOwnerKeyFingerprint) {
    throw new Error("ワークスペース所有者の端末鍵ピンが一致しません");
  }
}

export async function verifyWorkspaceGrantSet(
  checkpoint: WorkspaceCheckpoint,
  grants: WorkspaceGrantPayload[],
): Promise<boolean> {
  const targets = new Map(
    checkpoint.recipients.map((recipient) => [recipient.deviceId, recipient]),
  );
  if (grants.length !== targets.size) return false;
  const digest = await workspaceCheckpointDigest(checkpoint);
  for (const grant of grants) {
    const target = targets.get(grant.targetDeviceId);
    if (
      !target ||
      target.membershipId !== grant.membershipId ||
      target.userId !== grant.targetUserId ||
      target.keyFingerprint !== grant.targetKeyFingerprint
    ) {
      return false;
    }
    targets.delete(grant.targetDeviceId);
    if (!grantMatchesCheckpoint({ ...grant, checkpoint })) return false;
    if (
      !(await verifyDeviceSignature(
        grant.approverSignPublicKey,
        grant.signature,
        workspaceGrantSignTranscript(grant, digest),
      ))
    ) {
      return false;
    }
  }
  return true;
}

export async function openWorkspaceKeyGrant(params: {
  grant: WorkspaceKeyGrant;
  targetUserId: string;
  targetDevice: DeviceKeyPair;
  pinnedOwnerKeyFingerprint: string;
}) {
  const parsed = v.parse(workspaceKeyGrantSchema, params.grant);
  assertGrantMatchesRecipientAndOwner({ ...params, grant: parsed });
  if (!(await verifyWorkspaceCheckpoint(parsed.checkpoint))) {
    throw new Error("ワークスペース鍵配布チェックポイントの署名を検証できません");
  }
  const listed = parsed.checkpoint.recipients.find(
    (r) =>
      r.membershipId === parsed.membershipId &&
      r.userId === parsed.targetUserId &&
      r.deviceId === parsed.targetDeviceId &&
      r.keyFingerprint === parsed.targetKeyFingerprint &&
      r.signPublicKey === params.targetDevice.signPublicKey &&
      r.encryptPublicKey === params.targetDevice.encryptPublicKey,
  );
  if (!listed) throw new Error("配布チェックポイントに自端末が含まれていません");
  const checkpointDigest = await workspaceCheckpointDigest(
    checkpointBodyFromSigned(parsed.checkpoint),
  );
  const validSig = await verifyDeviceSignature(
    parsed.approverSignPublicKey,
    parsed.signature,
    workspaceGrantSignTranscript(parsed, checkpointDigest),
  );
  if (!validSig) throw new Error("ワークスペース鍵配布の署名を検証できません");
  const aad = workspaceGrantAAD({ ...parsed, checkpointDigest });
  const aesKey = await deriveGrantAesKey(
    await openGrantSource(params.targetDevice.encryptPrivateKey, parsed.ephemeralPublicKey),
    aad,
    WORKSPACE_GRANT_SALT,
  );
  const rawKey = await open(aesKey, parsed.wrappedKey, aad);
  if (rawKey.length !== 32) {
    rawKey.fill(0);
    throw new Error("ワークスペースの鍵長が不正です");
  }
  return {
    rawKey,
    membershipId: listed.membershipId,
    role: listed.role,
    ownerDeviceId: parsed.approverDeviceId,
    ownerSignPublicKey: parsed.approverSignPublicKey,
    ownerKeyFingerprint: parsed.approverKeyFingerprint,
  };
}

export function formatWorkspaceVerificationCode(params: {
  workspaceId: string;
  userId: string;
  deviceId: string;
  keyFingerprint: string;
}): string {
  const workspaceId = v.parse(idSchema, params.workspaceId);
  const userId = v.parse(idSchema, params.userId);
  const deviceId = v.parse(idSchema, params.deviceId);
  const keyFingerprint = v.parse(fingerprintSchema, params.keyFingerprint);
  return `${WORKSPACE_VERIFY_PREFIX}.${workspaceId}.${userId}.${deviceId}.${keyFingerprint}`;
}

export function parseWorkspaceVerificationCode(input: string) {
  const parts = input.trim().split(".");
  if (parts.length !== 5 || parts[0] !== WORKSPACE_VERIFY_PREFIX) return null;
  const workspaceId = v.safeParse(idSchema, parts[1]);
  const userId = v.safeParse(idSchema, parts[2]);
  const deviceId = v.safeParse(idSchema, parts[3]);
  const keyFingerprint = v.safeParse(fingerprintSchema, parts[4]);
  if (!workspaceId.success || !userId.success || !deviceId.success || !keyFingerprint.success) {
    return null;
  }
  return {
    workspaceId: workspaceId.output,
    userId: userId.output,
    deviceId: deviceId.output,
    keyFingerprint: keyFingerprint.output,
  };
}
