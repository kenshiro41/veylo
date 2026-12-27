import {
  admissionResponses,
  type WorkspaceAdmission,
  type WorkspaceCheckpoint,
  type WorkspaceRecipientDevice,
} from "@veylo/shared";
import { validAdmissionTransition } from "./workspace-admission";
import { verifyWorkspaceCheckpoint, workspaceCheckpointDigest } from "./workspace-grants";

const deviceIdentity = (device: WorkspaceRecipientDevice) =>
  JSON.stringify([device.membershipId, device.userId, device.deviceId, device.keyFingerprint]);

export function retiredWorkspaceDevices(
  previous: WorkspaceCheckpoint,
  recipients: WorkspaceRecipientDevice[],
  admission?: WorkspaceAdmission,
) {
  const admitted = new Set(admissionResponses(admission).map((r) => r.recipient.deviceId));
  const retained = new Set(recipients.map(deviceIdentity));
  return [
    ...new Set([
      ...(previous.retiredDeviceIds ?? []),
      ...previous.recipients
        .filter((device) => !retained.has(deviceIdentity(device)))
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

export async function verifyWorkspaceTransition(
  previous: WorkspaceCheckpoint,
  next: WorkspaceCheckpoint,
) {
  return (
    !next.ownerReset && workspaceSignerAuthorized(previous, next) && validSuccessor(previous, next)
  );
}

// Checks the shape and signatures only. A new signer requires separate recovery authorization.
export async function verifyOwnerResetTransition(
  previous: WorkspaceCheckpoint,
  next: WorkspaceCheckpoint,
) {
  const [owner] = next.recipients;
  return (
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
