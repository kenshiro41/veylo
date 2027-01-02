import * as v from "valibot";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  commitDeviceIdentity,
  prepareDeviceIdentity,
} from "@/application/devices/device-identity.client";
import {
  publishWorkspaceRotation,
  rotateSharedWorkspace,
  stopSharedWorkspace,
} from "@/application/workspaces/workspace-rotation.client";
import {
  loadStagedWorkspaceRotation,
  commitVerifiedWorkspaceCheckpoint,
  stageWorkspaceRotation,
} from "@/application/workspaces/workspace-trust.client";
import { ApiError, api } from "@veylo/api-client";
import {
  type DeviceKeyPair,
  createWorkspaceKeyGrants,
  generateRecoveryKey,
  newWorkspace,
  setupSyncedVault,
  signWorkspaceCheckpoint,
} from "@veylo/crypto";
import { WORKSPACE_GRANT_SUITE, type Workspace } from "@veylo/shared";
import { type WorkspaceRotateBody, workspaceRotateSchema } from "@veylo/shared/requests";
import { type LocalStore, createAccountStore, deleteAccountStore } from "@veylo/storage";

vi.mock(
  "@simplewebauthn/browser",
  async () => (await import("@/application/account/passkey-mock")).webauthn,
);

const assertScope = () => undefined;
const storesToClean: { store: LocalStore; accountId: string }[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (storesToClean.length > 0) {
    const entry = storesToClean.pop();
    if (!entry) continue;
    entry.store.close();
    await deleteAccountStore(entry.accountId);
  }
});

async function makeWorkspaceFixture() {
  const recoveryKey = generateRecoveryKey();
  const created = await setupSyncedVault(recoveryKey);
  const keys = created.keys;
  const userId = created.bundle.id;
  const deviceId = crypto.randomUUID();
  const store = createAccountStore(userId);
  storesToClean.push({ store, accountId: userId });
  await store.meta.put({ key: "bundle", value: created.bundle });
  const identity = await prepareDeviceIdentity(store, deviceId);
  await commitDeviceIdentity(store, identity);
  const wsCreated = await newWorkspace(created.bundle, keys, "Team");
  const workspace: Workspace = {
    id: wsCreated.id,
    ownerId: userId,
    metadata: wsCreated.metadata,
    access: wsCreated.access,
    keyVersion: 1,
    history: wsCreated.history,
  };
  return {
    recoveryKey,
    bundle: created.bundle,
    keys,
    userId,
    deviceId,
    store,
    identity,
    workspace,
  };
}

async function makeRotationPayload(params: {
  userId: string;
  deviceId: string;
  identity: DeviceKeyPair;
  workspace: Workspace;
}) {
  const { userId, deviceId, identity, workspace } = params;
  const rawKey = crypto.getRandomValues(new Uint8Array(32));
  const ownerMembershipId = crypto.randomUUID();
  const recipients = [
    {
      membershipId: ownerMembershipId,
      userId,
      role: "editor" as const,
      deviceId,
      keyFingerprint: identity.fingerprint,
      signPublicKey: identity.signPublicKey,
      encryptPublicKey: identity.encryptPublicKey,
    },
  ];
  const historyDigest = workspace.history?.head.digest ?? "A".repeat(43);
  const metadata = workspace.metadata ?? { v: 1, iv: "A".repeat(16), data: "A".repeat(64) };
  const checkpoint = await signWorkspaceCheckpoint(identity.signPrivateKey, {
    v: 1,
    suite: WORKSPACE_GRANT_SUITE,
    workspaceId: workspace.id,
    ownerId: userId,
    ownerDeviceId: deviceId,
    ownerSignPublicKey: identity.signPublicKey,
    ownerEncryptPublicKey: identity.encryptPublicKey,
    ownerKeyFingerprint: identity.fingerprint,
    keyVersion: 2,
    historyDigest,
    rotationId: crypto.randomUUID(),
    metadata,
    removedMembershipIds: [],
    rotatedAt: Date.now(),
    members: [{ userId, membershipId: ownerMembershipId, role: "editor" as const }],
    recipients,
  });
  const grants = await createWorkspaceKeyGrants({
    workspaceKeyBytes: rawKey,
    checkpoint,
    approverDevice: identity,
    recipients,
  });
  const grantInputs = grants.map(({ checkpoint: _ignored, ...grant }) => grant);
  const history = workspace.history ?? {
    v: 1 as const,
    kind: "workspace" as const,
    vaultId: workspace.id,
    previous: null,
    keyVersions: [1],
    head: { keyVersion: 2, digest: checkpoint.historyDigest },
    envelope: { v: 1 as const, iv: "A".repeat(16), data: "A".repeat(64) },
  };
  const payload: WorkspaceRotateBody = v.parse(workspaceRotateSchema, {
    rotationId: checkpoint.rotationId,
    baseVersion: 1,
    baseMetadata: workspace.metadata ?? null,
    metadata: checkpoint.metadata,
    history,
    removedMembershipIds: [],
    checkpoint,
    grants: grantInputs,
  });
  return { checkpoint, firstGrant: grants[0], payload };
}

it("guards stopSharedWorkspace and rotateSharedWorkspace preconditions", async () => {
  const { bundle, keys, deviceId, store, workspace } = await makeWorkspaceFixture();

  // Non-owner cannot stop sharing
  await expect(
    stopSharedWorkspace({
      store,
      bundle,
      keys,
      workspace: { ...workspace, ownerId: crypto.randomUUID() },
      sessionDeviceId: deviceId,
      assertScope,
    }),
  ).rejects.toThrow("共有を停止できるのは所有者だけです");

  // grantRequired without confirmed checkpoint throws
  await expect(
    stopSharedWorkspace({
      store,
      bundle,
      keys,
      workspace: { ...workspace, grantRequired: true },
      sessionDeviceId: deviceId,
      assertScope,
    }),
  ).rejects.toThrow("検証済みの参加資格がありません");

  // rotateSharedWorkspace rejects non-owner or keyPending
  await expect(
    rotateSharedWorkspace({
      store,
      bundle,
      keys,
      workspace: { ...workspace, keyPending: true },
      sessionDeviceId: deviceId,
      removedMembershipIds: [],
      assertScope,
    }),
  ).rejects.toThrow("共有鍵を更新できるのは所有者だけです");
});

it("publishWorkspaceRotation handles success, non-conflict errors, 409 confirmation, and 409 discard", async () => {
  const { bundle, keys, userId, deviceId, store, identity, workspace } =
    await makeWorkspaceFixture();
  const { checkpoint, firstGrant, payload } = await makeRotationPayload({
    userId,
    deviceId,
    identity,
    workspace,
  });

  // Direct success returns undefined
  const rotateSpy = vi
    .spyOn(api.v1.workspaces, "rotate")
    .mockResolvedValueOnce({ ok: true, replayed: false });
  expect(await publishWorkspaceRotation(store, payload, assertScope)).toBeUndefined();
  expect(rotateSpy).toHaveBeenCalledTimes(1);

  // Non-conflict, non-lost error rethrows directly
  rotateSpy.mockRejectedValueOnce(new ApiError(400, { error: "BAD_REQUEST" }));
  await expect(publishWorkspaceRotation(store, payload, assertScope)).rejects.toThrow("API: 400");

  // 409 conflict where server actually published our version -> confirms via claimGrant and returns remote
  const publishedWorkspace: Workspace = {
    ...workspace,
    grantRequired: true,
    keyVersion: 2,
    history: payload.history,
  };
  rotateSpy.mockRejectedValueOnce(new ApiError(409, { error: "KEY_CONFLICT" }));
  vi.spyOn(api.v1.workspaces, "list").mockResolvedValueOnce([publishedWorkspace]);
  vi.spyOn(api.v1.workspaces, "grantOptions").mockResolvedValueOnce({
    challenge: "challenge-1",
    deviceId,
  });
  vi.spyOn(api.v1.workspaces, "claimGrant").mockResolvedValueOnce({
    grant: firstGrant,
  });
  const remote = await publishWorkspaceRotation(store, payload, assertScope);
  expect(remote).toStrictEqual([publishedWorkspace]);

  // 409 conflict where server still has baseVersion (rejected) -> discards staged rotation and rethrows
  await stageWorkspaceRotation(
    store,
    {
      previous: undefined,
      staged: undefined,
      pendingRemovals: { membershipIds: [], deviceIds: [] },
      payload,
    },
    assertScope,
  );
  expect(await loadStagedWorkspaceRotation(store, workspace.id)).toBeDefined();
  rotateSpy.mockRejectedValueOnce(new ApiError(409, { error: "KEY_CONFLICT" }));
  vi.spyOn(api.v1.workspaces, "list").mockResolvedValueOnce([workspace]);
  await expect(publishWorkspaceRotation(store, payload, assertScope)).rejects.toThrow("API: 409");
  expect(await loadStagedWorkspaceRotation(store, workspace.id)).toBeUndefined();

  // stopSharedWorkspace rejects non-grantRequired when a confirmed checkpoint exists
  await commitVerifiedWorkspaceCheckpoint(store, {
    previous: undefined,
    next: checkpoint,
    chain: [],
  });
  await expect(
    stopSharedWorkspace({
      store,
      bundle,
      keys,
      workspace,
      sessionDeviceId: deviceId,
      assertScope,
    }),
  ).rejects.toThrow("署名済みの共有鍵配布状態を確認してください");
});
