import { expect, it, vi } from "vite-plus/test";
import { registerFixtureHooks } from "@/application/account/vault-auth.fixture";
import { commitDeviceIdentity } from "@/application/devices/device-identity.client";
import { runtime } from "@/application/vault-runtime.client";
import {
  departedWorkspaceMembers,
  openAccountStore,
  ownerRecoveryActions,
  previewWorkspaceRosterChange,
  useVault,
} from "@/application/vault.client";
import { api } from "@veylo/api-client";
import {
  generateDeviceKeyPair,
  signWorkspaceCheckpoint,
  workspaceCheckpointDigest,
} from "@veylo/crypto";
import { requireValue } from "@veylo/shared";
import { testSession } from "../../../../../tests/fixtures/session";
import { buildSignedRotationFixture } from "../../../../../tests/fixtures/workspace-rotation";
import { prepareRotationRecovery } from "./workspace-recovery.client";
import { loadStagedWorkspaceRotation } from "./workspace-trust.client";

vi.mock(import("@/application/account/passkeys.client"), async (load) => ({
  ...(await load()),
  reauthenticate: vi.fn(),
}));
registerFixtureHooks({ seedVault: false });

async function openOwnerWorkspace() {
  const f = await buildSignedRotationFixture();
  const { bundle, recoveryKey } = f.owner;
  const membershipId = crypto.randomUUID();
  const checkpoint = await signWorkspaceCheckpoint(f.ownerDevice.signPrivateKey, {
    ...f.body,
    members: [{ membershipId, userId: bundle.id, role: "editor" }, ...f.body.members],
  });
  const workspace = {
    ...f.nextWorkspace,
    name: "Team Vault",
    membershipId,
    role: "editor" as const,
    rotationPending: true,
    grantRequired: true,
    keyPending: true,
  };
  const store = await openAccountStore(bundle.id);
  const identity = await generateDeviceKeyPair(crypto.randomUUID());
  await commitDeviceIdentity(store, identity);
  runtime.keys = new Map(f.owner.keys);
  runtime.keys.delete(workspace.id);
  runtime.keys.delete(`${workspace.id}:1`);
  useVault.reset({
    phase: "open",
    bundle,
    workspaces: [workspace],
    session: { ...testSession(), userId: bundle.id, deviceId: identity.deviceId },
  });
  try {
    const { wrap } = requireValue(
      await prepareRotationRecovery(bundle, checkpoint, f.currentKeyBytes, recoveryKey),
    );
    return { store, workspace, checkpoint, wrap, recoveryKey, member: f.member.bundle, identity };
  } finally {
    f.currentKeyBytes.fill(0);
  }
}

it("uses only a confirmed roster for departures and rejects a session change during lookup", async () => {
  const { store, workspace, checkpoint, member } = await openOwnerWorkspace();
  const { id } = workspace;
  const key = "workspace-checkpoint:" + id;
  await store.meta.put({ key, value: checkpoint });
  expect(await ownerRecoveryActions.code(id)).toBe(await workspaceCheckpointDigest(checkpoint));
  const list = vi.spyOn(api.v1.workspaces.members, "list").mockResolvedValue([]);
  expect(await departedWorkspaceMembers(id)).toStrictEqual(
    checkpoint.members.filter((m) => m.userId === member.id),
  );
  list.mockImplementationOnce(async () => {
    useVault.setState({ session: testSession() });
    return [];
  });
  await expect(departedWorkspaceMembers(id)).rejects.toThrow("クラウドセッション");
  await store.meta.put({ key, value: { ...checkpoint, keyVersion: 3 } });
  await expect(ownerRecoveryActions.code(id)).rejects.toThrow("共有鍵を確認できません");
  await expect(departedWorkspaceMembers(id)).rejects.toThrow("検証済みの参加資格");
  useVault.setState({ bundle: member });
  await expect(previewWorkspaceRosterChange(id)).rejects.toThrow("所有者だけ");
  await expect(departedWorkspaceMembers(id)).rejects.toThrow("共有鍵の更新待ち");
});

it("requires independent confirmation and retains an owner-only rotation after a failed publish", async () => {
  const { store, workspace, checkpoint, wrap, recoveryKey, identity } = await openOwnerWorkspace();
  const { id } = workspace;
  vi.spyOn(api.v1.workspaces, "checkpoint").mockResolvedValue(checkpoint);
  vi.spyOn(api.v1.workspaces, "recovery").mockResolvedValue([wrap]);
  vi.spyOn(api.v1.workspaces, "history").mockResolvedValue([workspace.history]);
  vi.spyOn(api.v1.workspaces.members, "list").mockResolvedValue([]);
  vi.spyOn(api.v1.workspaces, "recipients").mockResolvedValue([
    {
      ...requireValue(checkpoint.members.find((m) => m.userId === checkpoint.ownerId)),
      deviceId: identity.deviceId,
      keyFingerprint: identity.fingerprint,
      encryptPublicKey: identity.encryptPublicKey,
      signPublicKey: identity.signPublicKey,
    },
  ]);
  vi.spyOn(api.v1.workspaces, "list").mockResolvedValue([]);
  const rotate = vi.spyOn(api.v1.workspaces, "rotate").mockRejectedValue(new Error("offline"));
  const restore = (digest: string) => ownerRecoveryActions.restore(id, digest, recoveryKey);
  await expect(restore("unconfirmed")).rejects.toThrow("照合コード");
  expect(rotate).not.toHaveBeenCalled();
  await expect(restore(wrap.checkpointDigest)).rejects.toThrow("offline");
  const staged = requireValue(await loadStagedWorkspaceRotation(store, id));
  expect(staged.checkpoint.ownerReset).toBe(true);
  expect(staged.checkpoint.recipients.map((r) => r.deviceId)).toStrictEqual([identity.deviceId]);
  expect(staged.removedMembershipIds).toStrictEqual(
    checkpoint.members.filter((m) => m.userId !== checkpoint.ownerId).map((m) => m.membershipId),
  );
  expect(runtime.keys.has(id)).toBe(false);
});
