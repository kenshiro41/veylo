import { expect, it } from "vite-plus/test";
import {
  WORKSPACE_GRANT_SUITE,
  type WorkspaceCheckpoint,
  type WorkspaceRecipientDevice,
} from "@veylo/shared";
import { generateDeviceKeyPair, signWorkspaceCheckpoint, workspaceCheckpointDigest } from "./index";
import { retiredWorkspaceDevices, verifyWorkspaceTransition } from "./workspace-transitions";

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
  expect(next.retiredDeviceIds).toEqual([b.deviceId]);
  expect(await verifyWorkspaceTransition(root, next)).toBe(true);
  const resurrected = await successor(next, a, [recipient(a), recipient(b)]);
  expect(await verifyWorkspaceTransition(next, resurrected)).toBe(false);
  const revokedSigner = await successor(next, b, [recipient(a)]);
  expect(await verifyWorkspaceTransition(next, revokedSigner)).toBe(false);
});
