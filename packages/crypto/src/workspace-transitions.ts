import {
  admissionResponses,
  WORKSPACE_GRANT_SUITE,
  PQ_REVIEW,
  CLASSICAL_SUITE,
  type WorkspaceAdmission,
  type WorkspaceCheckpoint,
  type WorkspaceRecipientDevice,
} from "@veylo/shared";
import { type DeviceKeyPair } from "./device-keys";
import { ECDSA_SIGN, verifyClassical } from "./legacy-auth";
import { encoder, encode } from "./primitives";
import { validAdmissionTransition } from "./workspace-admission";
import {
  verifyHistoricalCheckpoint,
  verifyWorkspaceCheckpoint,
  workspaceCheckpointDigest,
} from "./workspace-grants";

const deviceIdentity = (device: WorkspaceRecipientDevice) =>
  JSON.stringify([device.membershipId, device.userId, device.deviceId, device.keyFingerprint]);

export function retiredWorkspaceDevices(
  previous: WorkspaceCheckpoint,
  recipients: WorkspaceRecipientDevice[],
  admission?: WorkspaceAdmission,
) {
  const admitted = new Set(admissionResponses(admission).map((r) => r.recipient.deviceId));
  const identity =
    previous.suite === WORKSPACE_GRANT_SUITE
      ? deviceIdentity
      : (device: WorkspaceRecipientDevice) =>
          JSON.stringify([device.membershipId, device.userId, device.deviceId]);
  const retained = new Set(recipients.map(identity));
  return [
    ...new Set([
      ...(previous.retiredDeviceIds ?? []),
      ...previous.recipients
        .filter((device) => !retained.has(identity(device)))
        .map((device) => device.deviceId),
    ]),
  ]
    .filter((id) => !admitted.has(id))
    .toSorted();
}

function workspaceSignerAuthorized(previous: WorkspaceCheckpoint, next: WorkspaceCheckpoint) {
  return previous.recipients.some(
    (device) =>
      device.userId === previous.ownerId &&
      device.deviceId === next.ownerDeviceId &&
      device.keyFingerprint === next.ownerKeyFingerprint &&
      device.signPublicKey === next.ownerSignPublicKey &&
      device.encryptPublicKey === next.ownerEncryptPublicKey,
  );
}

function membershipIdentities(members: WorkspaceCheckpoint["members"]) {
  return members
    .map(({ membershipId, userId }) => JSON.stringify([membershipId, userId]))
    .toSorted();
}

function validMembershipTransition(previous: WorkspaceCheckpoint, next: WorkspaceCheckpoint) {
  const remaining = previous.members.filter(
    (member) => !next.removedMembershipIds.includes(member.membershipId),
  );
  return (
    next.removedMembershipIds.every((id) =>
      previous.members.some(
        (member) => member.membershipId === id && member.userId !== previous.ownerId,
      ),
    ) &&
    JSON.stringify(membershipIdentities(remaining)) ===
      JSON.stringify(membershipIdentities(next.members))
  );
}

function migrationMessage(digest: string, id: string, fingerprint: string) {
  return JSON.stringify([
    "veylo",
    "workspace-suite-migration",
    WORKSPACE_GRANT_SUITE,
    digest,
    id,
    fingerprint,
  ]);
}

export async function signWorkspaceMigration(
  previous: WorkspaceCheckpoint,
  old: DeviceKeyPair,
  next: DeviceKeyPair,
) {
  if (
    !PQ_REVIEW ||
    previous.suite !== CLASSICAL_SUITE ||
    old.deviceId !== next.deviceId ||
    !previous.recipients.some(
      (r) =>
        r.userId === previous.ownerId &&
        r.deviceId === old.deviceId &&
        r.signPublicKey === old.signPublicKey &&
        r.encryptPublicKey === old.encryptPublicKey,
    ) ||
    !(await verifyHistoricalCheckpoint(previous))
  ) {
    throw new Error("移行前の所有者端末を確認できません");
  }
  const message = migrationMessage(
    await workspaceCheckpointDigest(previous),
    old.deviceId,
    next.fingerprint,
  );
  return encode(
    new Uint8Array(
      await crypto.subtle.sign(ECDSA_SIGN, old.signPrivateKey, encoder.encode(message)),
    ),
  );
}

async function verifyMigration(previous: WorkspaceCheckpoint, next: WorkspaceCheckpoint) {
  const old = previous.recipients.find(
    (r) => r.userId === previous.ownerId && r.deviceId === next.ownerDeviceId,
  );
  if (
    !PQ_REVIEW ||
    previous.suite !== CLASSICAL_SUITE ||
    next.suite !== WORKSPACE_GRANT_SUITE ||
    !old ||
    !next.migrationSignature ||
    next.admission ||
    next.ownerReset ||
    !workspaceSignerAuthorized(next, next) ||
    !(await verifyHistoricalCheckpoint(previous))
  ) {
    return false;
  }
  const message = migrationMessage(
    await workspaceCheckpointDigest(previous),
    old.deviceId,
    next.ownerKeyFingerprint,
  );
  try {
    return (
      (await verifyClassical(old.signPublicKey, next.migrationSignature, message, false)) &&
      (await validSuccessor(previous, next))
    );
  } catch {
    return false;
  }
}

export async function verifyWorkspaceTransition(
  previous: WorkspaceCheckpoint,
  next: WorkspaceCheckpoint,
) {
  if (previous.suite !== next.suite) return verifyMigration(previous, next);
  return (
    !next.migrationSignature &&
    !next.ownerReset &&
    workspaceSignerAuthorized(previous, next) &&
    validSuccessor(previous, next)
  );
}

// Checks the shape and signatures only. A new signer requires separate recovery authorization.
export async function verifyOwnerResetTransition(
  previous: WorkspaceCheckpoint,
  next: WorkspaceCheckpoint,
) {
  const [owner] = next.recipients;
  return (
    !next.migrationSignature &&
    Boolean(next.ownerReset) &&
    !next.admission &&
    next.members.length === 1 &&
    next.recipients.length === 1 &&
    owner.userId === previous.ownerId &&
    owner.deviceId === next.ownerDeviceId &&
    owner.keyFingerprint === next.ownerKeyFingerprint &&
    owner.signPublicKey === next.ownerSignPublicKey &&
    owner.encryptPublicKey === next.ownerEncryptPublicKey &&
    previous.members.some(
      (m) =>
        m.userId === previous.ownerId &&
        m.membershipId === owner.membershipId &&
        m.role === owner.role,
    ) &&
    !previous.recipients.some(
      (r) =>
        r.deviceId === owner.deviceId ||
        r.signPublicKey === owner.signPublicKey ||
        r.encryptPublicKey === owner.encryptPublicKey,
    ) &&
    (await verifyWorkspaceCheckpoint(previous)) &&
    validSuccessor(previous, next)
  );
}

async function validSuccessor(previous: WorkspaceCheckpoint, next: WorkspaceCheckpoint) {
  const retired = retiredWorkspaceDevices(previous, next.recipients, next.admission);
  return (
    next.workspaceId === previous.workspaceId &&
    next.ownerId === previous.ownerId &&
    next.keyVersion === previous.keyVersion + 1 &&
    next.previousCheckpointDigest === (await workspaceCheckpointDigest(previous)) &&
    (next.admission
      ? await validAdmissionTransition(previous, next, next.admission)
      : validMembershipTransition(previous, next)) &&
    !next.recipients.some((device) => retired.includes(device.deviceId)) &&
    JSON.stringify(retired) === JSON.stringify((next.retiredDeviceIds ?? []).toSorted()) &&
    (await verifyWorkspaceCheckpoint(next))
  );
}
