import { expect, it, vi } from "vite-plus/test";
import { registerFixtureHooks } from "@/application/account/vault-auth.fixture";
import { openAccountStore } from "@/application/vault.client";
import {
  acceptWorkspaceOffer,
  createWorkspaceOffer,
  generateDeviceKeyPair,
  retiredWorkspaceDevices,
  signWorkspaceCheckpoint,
  generateRecoveryKey,
  workspaceCheckpointDigest,
  verifyRecoverySignature,
  openOwnerWorkspaceRecovery,
  rotateVaultWithNewAccessKey,
} from "@veylo/crypto";
import { ownerRecoveryTranscript, requireValue } from "@veylo/shared";
import { buildSignedRotationFixture } from "../../../../../tests/fixtures/workspace-rotation";
import { verifyReceivedWorkspaceCheckpoint } from "./workspace-checkpoint-chain.client";
import { prepareRotationRecovery, prepareOwnerRewraps } from "./workspace-recovery.client";
import { receiptKey } from "./workspace-trust.client";
registerFixtureHooks({ seedVault: false });
it("requires a locally confirmed checkpoint before replacing an owner's recovery wrap", async () => {
  const f = await buildSignedRotationFixture();
  const { bundle, recoveryKey } = f.owner;
  const { checkpoint } = f;
  const store = await openAccountStore(bundle.id);
  const confirmedDigest = await workspaceCheckpointDigest(checkpoint);
  await expect(
    prepareRotationRecovery(bundle, checkpoint, f.currentKeyBytes, generateRecoveryKey()),
  ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));
  const { wrap, signature } = requireValue(
    await prepareRotationRecovery(bundle, checkpoint, f.currentKeyBytes, recoveryKey),
  );
  f.currentKeyBytes.fill(0);
  expect(
    await verifyRecoverySignature(
      f.owner.recoveryPublicKey,
      signature,
      ownerRecoveryTranscript(bundle.id, wrap),
    ),
  ).toBe(true);
  const keys = { recoveryKey, nextRecoveryKey: generateRecoveryKey() };
  const next = await rotateVaultWithNewAccessKey(bundle, bundle.vaults[0].id, keys);
  next.vakBytes.fill(0);
  await store.meta.put({ key: "bundle", value: bundle });
  vi.stubGlobal("fetch", async () => Response.json([wrap]));
  const replace = () => prepareOwnerRewraps(store, next.bundle, keys);
  await expect(replace()).rejects.toThrow("必要なデータがありません");
  await store.meta.put({
    key: "workspace-checkpoint:" + checkpoint.workspaceId,
    value: checkpoint,
  });
  wrap.recoveryVersion = 2;
  await expect(replace()).rejects.toThrow("共有鍵の確認情報が一致しません");
  wrap.recoveryVersion = 1;
  const [replacement] = requireValue(await replace());
  expect(replacement.recoveryVersion).toBe(2);
  const restored = await openOwnerWorkspaceRecovery(
    { bundle: next.bundle, recoveryKey: keys.nextRecoveryKey, checkpoint, confirmedDigest },
    replacement.wrappedKey,
    async () => f.nextWorkspace.history,
  );
  expect(restored.has(checkpoint.workspaceId)).toBe(true);
});

it("requires a fresh signed membership receipt to cross an owner reset", async () => {
  const f = await buildSignedRotationFixture();
  f.currentKeyBytes.fill(0);
  const { ownerDevice, memberDevice, recipient, body } = f;
  const store = await openAccountStore(f.member.bundle.id);
  const member = {
    userId: body.ownerId,
    membershipId: crypto.randomUUID(),
    role: "editor" as const,
  };
  const device = (pair: typeof ownerDevice) => ({
    ...member,
    deviceId: pair.deviceId,
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    keyFingerprint: pair.fingerprint,
  });
  const previous = await signWorkspaceCheckpoint(ownerDevice.signPrivateKey, {
    ...body,
    members: [member, ...body.members],
    recipients: [device(ownerDevice), recipient],
  });
  const { workspaceId, ownerId } = previous;
  await store.meta.put({ key: "workspace-checkpoint:" + workspaceId, value: previous });
  const replacement = await generateDeviceKeyPair(crypto.randomUUID());
  const reset = await signWorkspaceCheckpoint(replacement.signPrivateKey, {
    ...body,
    ownerDeviceId: replacement.deviceId,
    ownerKeyFingerprint: replacement.fingerprint,
    ownerEncryptPublicKey: replacement.encryptPublicKey,
    ownerSignPublicKey: replacement.signPublicKey,
    keyVersion: 3,
    rotationId: crypto.randomUUID(),
    previousCheckpointDigest: await workspaceCheckpointDigest(previous),
    members: [member],
    recipients: [device(replacement)],
    removedMembershipIds: [recipient.membershipId],
    retiredDeviceIds: retiredWorkspaceDevices(previous, [device(replacement)]),
    ownerReset: true,
  });
  const admission = await acceptWorkspaceOffer(
    createWorkspaceOffer({
      workspaceId,
      ownerId,
      ownerDeviceId: replacement.deviceId,
      ownerKeyFingerprint: replacement.fingerprint,
      role: "viewer",
      previousCheckpointDigest: await workspaceCheckpointDigest(reset),
    }),
    recipient.userId,
    memberDevice,
  );
  const recipients = [device(replacement), admission.recipient];
  const next = await signWorkspaceCheckpoint(replacement.signPrivateKey, {
    ...reset,
    ownerReset: undefined,
    keyVersion: 4,
    rotationId: crypto.randomUUID(),
    previousCheckpointDigest: await workspaceCheckpointDigest(reset),
    members: [member, admission.recipient],
    recipients,
    removedMembershipIds: [],
    admission,
    rotatedAt: Date.now(),
    retiredDeviceIds: retiredWorkspaceDevices(reset, recipients, admission),
  });
  vi.stubGlobal("fetch", async () => Response.json(reset));
  const verify = () =>
    verifyReceivedWorkspaceCheckpoint(store, next, {
      userId: recipient.userId,
      deviceId: memberDevice.deviceId,
      fingerprint: memberDevice.fingerprint,
    });
  await expect(verify()).rejects.toThrow("参加要求");
  await store.meta.put({
    key: receiptKey(workspaceId, admission.recipient.membershipId),
    value: admission,
  });
  expect((await verify()).chain.map((c) => c.keyVersion)).toStrictEqual([2, 3, 4]);
});
