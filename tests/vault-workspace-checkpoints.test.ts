import { expect, it } from "vite-plus/test";
import { verifyReceivedWorkspaceCheckpoint } from "@/application/workspaces/workspace-checkpoint-chain.client";
import {
  commitVerifiedWorkspaceCheckpoint,
  loadConfirmedWorkspaceCheckpoint,
  verifyWorkspaceMemberCode,
} from "@/application/workspaces/workspace-trust.client";
import {
  formatWorkspaceVerificationCode,
  generateDeviceKeyPair,
  signWorkspaceCheckpoint,
  workspaceCheckpointDigest,
} from "../packages/crypto/src/index";
import { WORKSPACE_GRANT_SUITE, type WorkspaceCheckpoint } from "../packages/shared/src/index";
import { LocalStore } from "../packages/storage/src/index";

async function ownerFixture() {
  const [a, b] = await Promise.all(
    Array.from({ length: 2 }, () => generateDeviceKeyPair(crypto.randomUUID())),
  );
  const ownerId = crypto.randomUUID();
  const member = { membershipId: crypto.randomUUID(), userId: ownerId, role: "editor" as const };
  const signer = (device: typeof a) => ({
    ownerDeviceId: device.deviceId,
    ownerKeyFingerprint: device.fingerprint,
    ownerSignPublicKey: device.signPublicKey,
    ownerEncryptPublicKey: device.encryptPublicKey,
  });
  const recipients = [a, b].map((device) => ({
    ...member,
    deviceId: device.deviceId,
    keyFingerprint: device.fingerprint,
    signPublicKey: device.signPublicKey,
    encryptPublicKey: device.encryptPublicKey,
  }));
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
    recipients,
    rotatedAt: Date.now(),
  });
  const successor = async (previous: WorkspaceCheckpoint, device: typeof a) =>
    signWorkspaceCheckpoint(device.signPrivateKey, {
      ...previous,
      ...signer(device),
      keyVersion: previous.keyVersion + 1,
      previousCheckpointDigest: await workspaceCheckpointDigest(previous),
      rotationId: crypto.randomUUID(),
    });
  return { a, b, ownerId, root, successor };
}

it("imports authenticated successors on independent owner devices and rejects a confirmed fork", async () => {
  const { a, b, ownerId, root, successor } = await ownerFixture();
  const storeA = new LocalStore(crypto.randomUUID(), ownerId);
  const storeB = new LocalStore(crypto.randomUUID(), ownerId);
  const accept = async (
    store: LocalStore,
    device: typeof a,
    checkpoint: WorkspaceCheckpoint,
  ) => {
    const verified = await verifyReceivedWorkspaceCheckpoint(store, checkpoint, {
      userId: ownerId,
      deviceId: device.deviceId,
      fingerprint: device.fingerprint,
    });
    await store.transaction("rw", store.meta, () =>
      commitVerifiedWorkspaceCheckpoint(store, verified),
    );
  };
  try {
    await verifyWorkspaceMemberCode({
      store: storeB,
      workspaceId: root.workspaceId,
      peerUserId: ownerId,
      code: formatWorkspaceVerificationCode({
        workspaceId: root.workspaceId,
        userId: ownerId,
        deviceId: a.deviceId,
        keyFingerprint: a.fingerprint,
      }),
      expectedDevices: root.recipients,
      assertScope: () => {},
    });
    await accept(storeA, a, root);
    await accept(storeB, b, root);
    const second = await successor(root, b);
    const competing = await successor(root, a);
    await accept(storeB, b, second);
    await accept(storeA, a, second);
    await expect(accept(storeA, a, competing)).rejects.toThrow("分岐");
    const third = await successor(second, a);
    await accept(storeA, a, third);
    await accept(storeB, b, third);
    expect(await loadConfirmedWorkspaceCheckpoint(storeA, root.workspaceId)).toEqual(third);
    expect(await loadConfirmedWorkspaceCheckpoint(storeB, root.workspaceId)).toEqual(third);
    await expect(accept(storeB, b, root)).rejects.toThrow("巻き戻し");
  } finally {
    await Promise.all([storeA.delete(), storeB.delete()]);
  }
});
