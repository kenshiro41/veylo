import { expect, it, vi } from "vite-plus/test";
import { verifyReceivedWorkspaceCheckpoint } from "@/application/workspaces/workspace-checkpoint-chain.client";
import {
  commitVerifiedWorkspaceCheckpoint,
  receiptKey,
  loadConfirmedWorkspaceCheckpoint,
  verifyWorkspaceMemberCode,
} from "@/application/workspaces/workspace-trust.client";
import {
  formatWorkspaceVerificationCode,
  acceptWorkspaceOffer,
  createWorkspaceOffer,
  generateDeviceKeyPair,
  signWorkspaceCheckpoint,
  workspaceCheckpointDigest,
} from "../packages/crypto/src/index";
import { WORKSPACE_GRANT_SUITE, type WorkspaceCheckpoint } from "../packages/shared/src/index";
import { LocalStore } from "../packages/storage/src/index";
import { routeFetch } from "./fixtures/http";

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
  const accept = async (store: LocalStore, device: typeof a, checkpoint: WorkspaceCheckpoint) => {
    const verified = await verifyReceivedWorkspaceCheckpoint(store, checkpoint, {
      userId: ownerId,
      deviceId: device.deviceId,
      fingerprint: device.fingerprint,
    });
    await store.transaction("rw", store.meta, async () => {
      await commitVerifiedWorkspaceCheckpoint(store, verified);
    });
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
    expect(await loadConfirmedWorkspaceCheckpoint(storeA, root.workspaceId)).toStrictEqual(third);
    expect(await loadConfirmedWorkspaceCheckpoint(storeB, root.workspaceId)).toStrictEqual(third);
    await expect(accept(storeB, b, root)).rejects.toThrow("巻き戻し");
  } finally {
    await Promise.all([storeA.delete(), storeB.delete()]);
  }
});

it("requires a matching local admission to establish the guest's checkpoint", async () => {
  const { a, b, root: initial, ownerId, successor } = await ownerFixture();
  const root = await successor(initial, a);
  const device = await generateDeviceKeyPair(crypto.randomUUID());
  const userId = crypto.randomUUID();
  const store = new LocalStore(crypto.randomUUID(), userId);
  const previousCheckpointDigest = await workspaceCheckpointDigest(root);
  const offer = createWorkspaceOffer({
    workspaceId: root.workspaceId,
    previousCheckpointDigest,
    ownerId,
    ownerDeviceId: b.deviceId,
    ownerKeyFingerprint: b.fingerprint,
    role: "viewer",
  });
  const admission = await acceptWorkspaceOffer(offer, userId, device);
  const next = await signWorkspaceCheckpoint(b.signPrivateKey, {
    ...root,
    previousCheckpointDigest,
    keyVersion: root.keyVersion + 1,
    rotationId: crypto.randomUUID(),
    rotatedAt: Date.now(),
    admission,
    ownerDeviceId: b.deviceId,
    ownerKeyFingerprint: b.fingerprint,
    ownerSignPublicKey: b.signPublicKey,
    ownerEncryptPublicKey: b.encryptPublicKey,
    recipients: [...root.recipients, admission.recipient],
    members: [...root.members, { membershipId: offer.requestId, userId, role: "viewer" }],
  });
  const verify = () =>
    verifyReceivedWorkspaceCheckpoint(store, next, {
      userId,
      deviceId: device.deviceId,
      fingerprint: device.fingerprint,
    });
  // Earlier history may be unavailable to a new participant.
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        [`/api/workspaces/${root.workspaceId}/checkpoints/${root.keyVersion}`]: () =>
          Response.json(root),
      },
      () => new Response(null, { status: 404 }),
    ),
  );
  try {
    await expect(verify()).rejects.toThrow("参加要求");
    const key = receiptKey(root.workspaceId, offer.requestId);
    await store.meta.put({
      key,
      value: { ...admission, offer: { ...offer, ownerDeviceId: a.deviceId } },
    });
    await expect(verify()).rejects.toThrow("参加要求");
    await store.meta.put({ key, value: admission });
    expect((await verify()).next).toStrictEqual(next);
    // A receipt must never replace an existing local anchor on a divergent branch.
    const fork = await signWorkspaceCheckpoint(a.signPrivateKey, {
      ...initial,
      rotationId: crypto.randomUUID(),
    });
    await store.transaction("rw", store.meta, async () => {
      await commitVerifiedWorkspaceCheckpoint(store, {
        previous: undefined,
        next: fork,
        chain: [fork],
      });
    });
    await expect(verify()).rejects.toThrow("履歴が一致しません");
  } finally {
    vi.unstubAllGlobals();
    await store.delete();
  }
});
