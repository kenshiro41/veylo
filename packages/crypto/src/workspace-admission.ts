import * as v from "valibot";
import {
  WORKSPACE_GRANT_SUITE,
  admissionResponses,
  workspaceAdmissionSchema,
  workspaceOfferSchema,
  workspaceRecipientDeviceSchema,
  type WorkspaceOffer,
  type WorkspaceAdmission,
  type WorkspaceCheckpoint,
  type WorkspaceRecipientDevice,
} from "@veylo/shared";
import {
  computeDeviceFingerprint,
  signTranscript,
  verifyDeviceSignature,
  type DeviceKeyPair,
} from "./device-keys";

const lifetime = 10 * 60 * 1000;

function transcript(offer: WorkspaceOffer, recipient: WorkspaceRecipientDevice) {
  return JSON.stringify([
    "veylo-workspace-admission-v1",
    WORKSPACE_GRANT_SUITE,
    v.parse(workspaceOfferSchema, offer),
    v.parse(workspaceRecipientDeviceSchema, recipient),
  ]);
}

export function createWorkspaceOffer(
  scope: Omit<WorkspaceOffer, "requestId" | "nonce" | "expiresAt">,
) {
  return v.parse(workspaceOfferSchema, {
    ...scope,
    requestId: crypto.randomUUID(),
    nonce: crypto.randomUUID(),
    expiresAt: Date.now() + lifetime,
  });
}

export function offerCurrent(offer: WorkspaceOffer, now: number) {
  return now < offer.expiresAt && offer.expiresAt <= now + lifetime;
}

// Only call after independently comparing the owner's code and confirming history access.
export async function acceptWorkspaceOffer(
  offer: WorkspaceOffer,
  userId: string,
  device: DeviceKeyPair,
) {
  const parsed = v.parse(workspaceOfferSchema, offer);
  if (!offerCurrent(parsed, Date.now()) || userId === parsed.ownerId) {
    throw new Error("参加要求が無効です");
  }
  const recipient = v.parse(workspaceRecipientDeviceSchema, {
    membershipId: parsed.requestId,
    userId,
    role: parsed.role,
    deviceId: device.deviceId,
    keyFingerprint: device.fingerprint,
    signPublicKey: device.signPublicKey,
    encryptPublicKey: device.encryptPublicKey,
  });
  const signature = await signTranscript(device.signPrivateKey, transcript(parsed, recipient));
  return v.parse(workspaceAdmissionSchema, { offer: parsed, recipient, signature });
}

export async function verifyWorkspaceAdmission(admission: WorkspaceAdmission) {
  const seen = new Set<string>();
  for (const response of admissionResponses(admission)) {
    const { deviceId, userId } = response.recipient;
    if (
      seen.has(deviceId) ||
      userId !== admission.recipient.userId ||
      JSON.stringify(response.offer) !== JSON.stringify(admission.offer) ||
      !(await verifyResponse(response))
    ) {
      return false;
    }
    seen.add(deviceId);
  }
  return true;
}

async function verifyResponse(admission: WorkspaceAdmission) {
  const { offer, recipient, signature } = admission;
  return (
    recipient.membershipId === offer.requestId &&
    recipient.role === offer.role &&
    recipient.userId !== offer.ownerId &&
    recipient.deviceId !== offer.ownerDeviceId &&
    recipient.keyFingerprint ===
      (await computeDeviceFingerprint(
        recipient.deviceId,
        recipient.signPublicKey,
        recipient.encryptPublicKey,
      )) &&
    verifyDeviceSignature(recipient.signPublicKey, signature, transcript(offer, recipient))
  );
}

export async function validAdmissionTransition(
  previous: WorkspaceCheckpoint,
  next: WorkspaceCheckpoint,
  admission: WorkspaceAdmission,
) {
  const { offer, recipient } = admission;
  if (
    offer.workspaceId !== next.workspaceId ||
    offer.previousCheckpointDigest !== next.previousCheckpointDigest ||
    offer.ownerId !== next.ownerId ||
    offer.ownerDeviceId !== next.ownerDeviceId ||
    offer.ownerKeyFingerprint !== next.ownerKeyFingerprint ||
    !offerCurrent(offer, next.rotatedAt) ||
    next.removedMembershipIds.length ||
    previous.members.some(
      (m) => m.userId === recipient.userId || m.membershipId === recipient.membershipId,
    ) ||
    previous.recipients.some((r) => r.deviceId === recipient.deviceId)
  ) {
    return false;
  }
  const { membershipId, userId, role } = recipient;
  const members = [...previous.members, { membershipId, userId, role }];
  const devices = [
    ...previous.recipients,
    ...admissionResponses(admission).map((r) => r.recipient),
  ];
  return (
    next.members.length === members.length &&
    next.recipients.length === devices.length &&
    members.every((m) =>
      next.members.some(
        (n) => n.membershipId === m.membershipId && n.userId === m.userId && n.role === m.role,
      ),
    ) &&
    devices.every((d) =>
      next.recipients.some(
        (r) =>
          r.membershipId === d.membershipId &&
          r.deviceId === d.deviceId &&
          r.keyFingerprint === d.keyFingerprint,
      ),
    ) &&
    verifyWorkspaceAdmission(admission)
  );
}
