import { expect, it } from "vite-plus/test";
import {
  WORKSPACE_GRANT_SUITE,
  type WorkspaceCheckpoint,
  type WorkspaceRecipientDevice,
} from "@veylo/shared";
import { generateDeviceKeyPair, signWorkspaceCheckpoint, workspaceCheckpointDigest } from "./index";
import { acceptWorkspaceOffer, createWorkspaceOffer } from "./workspace-admission";
import {
  verifyOwnerResetTransition,
  retiredWorkspaceDevices,
  verifyWorkspaceTransition,
} from "./workspace-transitions";

async function fixture() {
  const [a, b, c] = await Promise.all(
    Array.from({ length: 3 }, () => generateDeviceKeyPair(crypto.randomUUID())),
  );
  const ownerId = crypto.randomUUID();
  const membershipId = crypto.randomUUID();
  const member = { membershipId, userId: ownerId, role: "editor" as const };
  const recipient = (device: typeof a): WorkspaceRecipientDevice => ({
    ...member,
    deviceId: device.deviceId,
    keyFingerprint: device.fingerprint,
    signPublicKey: device.signPublicKey,
    encryptPublicKey: device.encryptPublicKey,
  });
  const signer = (device: typeof a) => ({
    ownerDeviceId: device.deviceId,
    ownerKeyFingerprint: device.fingerprint,
    ownerSignPublicKey: device.signPublicKey,
    ownerEncryptPublicKey: device.encryptPublicKey,
  });
  const root = await signWorkspaceCheckpoint(a.signPrivateKey, {
    v: 1,
    suite: WORKSPACE_GRANT_SUITE,
    workspaceId: crypto.randomUUID(),
    ownerId,
    ...signer(a),
    rotationId: crypto.randomUUID(),
    metadata: { v: 1, iv: "A".repeat(16), data: "E".repeat(64) },
    removedMembershipIds: [],
    keyVersion: 2,
    historyDigest: "A".repeat(43),
    previousCheckpointDigest: null,
    retiredDeviceIds: [],
    members: [member],
    recipients: [recipient(a), recipient(b)],
    rotatedAt: Date.now(),
  });
  const successor = async (
    previous: WorkspaceCheckpoint,
    device: typeof a,
    recipients: WorkspaceRecipientDevice[],
    override: Partial<WorkspaceCheckpoint> = {},
  ) =>
    signWorkspaceCheckpoint(device.signPrivateKey, {
      ...previous,
      ...signer(device),
      keyVersion: previous.keyVersion + 1,
      previousCheckpointDigest: await workspaceCheckpointDigest(previous),
      retiredDeviceIds: retiredWorkspaceDevices(previous, recipients),
      rotationId: crypto.randomUUID(),
      recipients,
      ...override,
    });
  return { a, b, c, root, recipient, successor };
}

it("isolates owner recovery from ordinary signer succession and retires every previous device", async () => {
  const { a, b, c, root, recipient, successor } = await fixture();
  const reset = await successor(root, c, [recipient(c)], { ownerReset: true });
  expect(await verifyWorkspaceTransition(root, reset)).toBe(false);
  expect(await verifyOwnerResetTransition(root, reset)).toBe(true);
  expect(await verifyOwnerResetTransition(root, { ...reset, ownerReset: undefined })).toBe(false);
  expect(
    await verifyOwnerResetTransition(
      root,
      await successor(root, c, [recipient(c), recipient(b)], { ownerReset: true }),
    ),
  ).toBe(false);
  expect(
    await verifyOwnerResetTransition(
      root,
      await successor(root, a, [recipient(a)], { ownerReset: true }),
    ),
  ).toBe(false);
  expect(
    await verifyOwnerResetTransition(
      root,
      await successor(root, c, [recipient(c)], { ownerReset: true, retiredDeviceIds: [] }),
    ),
  ).toBe(false);
  expect(
    await verifyWorkspaceTransition(
      reset,
      await successor(reset, c, [recipient(c)], { ownerReset: undefined }),
    ),
  ).toBe(true);
});

it("accepts alternating authorized owners and newly admitted devices", async () => {
  const { a, b, c, root, recipient, successor } = await fixture();
  const next = await successor(root, b, [...root.recipients, recipient(c)]);
  expect(await verifyWorkspaceTransition(root, next)).toBe(true);
  const third = await successor(next, c, next.recipients);
  expect(await verifyWorkspaceTransition(next, third)).toBe(true);
  const fourth = await successor(third, a, third.recipients);
  expect(await verifyWorkspaceTransition(third, fourth)).toBe(true);
});

it("rejects unknown signers, forks and resurrection of retired devices", async () => {
  const { a, b, c, root, recipient, successor } = await fixture();
  const unknown = await successor(root, c, [...root.recipients, recipient(c)]);
  expect(await verifyWorkspaceTransition(root, unknown)).toBe(false);
  const fork = await successor(root, a, root.recipients, {
    previousCheckpointDigest: "Z".repeat(43),
  });
  expect(await verifyWorkspaceTransition(root, fork)).toBe(false);
  const next = await successor(root, a, [recipient(a)]);
  expect(next.retiredDeviceIds).toStrictEqual([b.deviceId]);
  expect(await verifyWorkspaceTransition(root, next)).toBe(true);
  const resurrected = await successor(next, a, [recipient(a), recipient(b)]);
  expect(await verifyWorkspaceTransition(next, resurrected)).toBe(false);
  const revokedSigner = await successor(next, b, [recipient(a)]);
  expect(await verifyWorkspaceTransition(next, revokedSigner)).toBe(false);
});

it("binds each admission to both devices, role, expiry and the confirmed generation", async () => {
  const { a, c, root, successor } = await fixture();
  const userId = crypto.randomUUID();
  async function join(previous: WorkspaceCheckpoint) {
    const offer = createWorkspaceOffer({
      workspaceId: root.workspaceId,
      ownerId: root.ownerId,
      ownerDeviceId: a.deviceId,
      ownerKeyFingerprint: a.fingerprint,
      role: "viewer",
      previousCheckpointDigest: await workspaceCheckpointDigest(previous),
    });
    const admission = await acceptWorkspaceOffer(offer, userId, c);
    const { membershipId, role } = admission.recipient;
    const next = await successor(previous, a, [...previous.recipients, admission.recipient], {
      members: [...previous.members, { membershipId, userId, role }],
      rotatedAt: Date.now(),
      admission,
      removedMembershipIds: [],
      retiredDeviceIds: [],
    });
    return { admission, next, offer, membershipId };
  }
  const { admission, next, offer, membershipId } = await join(root);
  await expect(acceptWorkspaceOffer(offer, root.ownerId, c)).rejects.toThrow("参加要求が無効です");
  expect(await verifyWorkspaceTransition(root, next)).toBe(true);
  for (const override of [
    { admission: undefined },
    { rotatedAt: offer.expiresAt },
    { admission: { ...admission, offer: { ...offer, nonce: crypto.randomUUID() } } },
  ]) {
    const invalid = await signWorkspaceCheckpoint(a.signPrivateKey, { ...next, ...override });
    expect(await verifyWorkspaceTransition(root, invalid)).toBe(false);
  }
  const removed = await successor(next, a, root.recipients, {
    members: root.members,
    admission: undefined,
    removedMembershipIds: [membershipId],
  });
  expect(await verifyWorkspaceTransition(next, removed)).toBe(true);
  const replay = await successor(removed, a, next.recipients, {
    members: next.members,
    admission,
    removedMembershipIds: [],
    retiredDeviceIds: [],
  });
  expect(await verifyWorkspaceTransition(removed, replay)).toBe(false);
  const rejoin = await join(removed);
  expect(rejoin.membershipId).not.toBe(membershipId);
  expect(await verifyWorkspaceTransition(removed, rejoin.next)).toBe(true);
});
