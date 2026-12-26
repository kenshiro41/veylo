import { reauthenticate } from "@/application/account/passkeys.client";
import { buildDeviceProof, loadDeviceIdentity } from "@/application/devices/device-identity.client";
import { api, isApiErrorCode } from "@veylo/api-client";
import {
  createWorkspaceKeyGrants,
  openWorkspaceKeyGrant,
  rotateWorkspace,
  rotateWorkspaceForMembers,
  signWorkspaceCheckpoint,
  verifyWorkspaceCheckpoint,
  workspaceCheckpointDigest,
  verifyWorkspaceTransition,
  verifyWorkspaceGrantSet,
  retiredWorkspaceDevices,
  type Unlocked,
} from "@veylo/crypto";
import {
  type KeyBundle,
  requireValue,
  type Workspace,
  type WorkspaceCheckpoint,
  WORKSPACE_GRANT_SUITE,
} from "@veylo/shared";
import { type WorkspaceRotateBody } from "@veylo/shared/requests";
import { type LocalStore } from "@veylo/storage";
import { publishWorkspace, responseMayHaveBeenLost } from "./workspace-publication.client";
import {
  appendAdmission,
  assertAuthorizedRoster,
  workspaceRotationRoster,
  type WorkspaceRosterApproval,
} from "./workspace-rotation-roster.client";
import {
  loadStagedWorkspaceRotation,
  loadPendingWorkspaceRemovals,
  loadConfirmedWorkspaceCheckpoint,
  stageWorkspaceRotation,
  discardRejectedRotation,
  type WorkspaceRevocations,
} from "./workspace-trust.client";

type RotationParams = {
  store: LocalStore;
  bundle: KeyBundle;
  keys: Unlocked;
  workspace: Workspace;
  identity: NonNullable<Awaited<ReturnType<typeof loadDeviceIdentity>>>;
  removedIds: string[];
  previous: WorkspaceCheckpoint | undefined;
  staged: WorkspaceRotateBody | undefined;
  pendingRemovals: WorkspaceRevocations;
  approval?: WorkspaceRosterApproval;
  assertScope: () => void;
};

async function signAndStageRotation(params: RotationParams): Promise<WorkspaceRotateBody> {
  const { store, bundle, keys, workspace, identity, removedIds } = params;
  const { previous, staged, assertScope, approval } = params;
  const baseVersion = workspace.keyVersion ?? 1;
  const { roster } = await workspaceRotationRoster(store, workspace, identity, {
    ownerId: bundle.id,
    removedIds,
    previous,
    pendingRemovals: params.pendingRemovals,
    roleChange: approval?.roleChange,
  });
  await assertAuthorizedRoster(previous, workspace, roster, {
    removedIds,
    approval,
    pendingDeviceIds: params.pendingRemovals.deviceIds,
  });
  const admission = approval?.admission;
  appendAdmission(roster, workspace, { previous, removedIds, admission });
  const rotationId = crypto.randomUUID();
  const { nextWorkspace, currentKeyBytes } = await rotateWorkspaceForMembers(
    bundle,
    keys,
    workspace,
  );
  try {
    const nextHistory = requireValue(nextWorkspace.history);
    const checkpoint = await signWorkspaceCheckpoint(identity.signPrivateKey, {
      v: 1,
      suite: WORKSPACE_GRANT_SUITE,
      workspaceId: workspace.id,
      ownerId: bundle.id,
      ownerDeviceId: identity.deviceId,
      ownerSignPublicKey: identity.signPublicKey,
      ownerEncryptPublicKey: identity.encryptPublicKey,
      ownerKeyFingerprint: identity.fingerprint,
      keyVersion: baseVersion + 1,
      historyDigest: nextHistory.head.digest,
      previousCheckpointDigest: previous ? await workspaceCheckpointDigest(previous) : null,
      admission,
      retiredDeviceIds: previous
        ? retiredWorkspaceDevices(previous, roster.recipients, admission)
        : [],
      rotationId,
      metadata: requireValue(nextWorkspace.metadata),
      removedMembershipIds: removedIds,
      ...roster,
      rotatedAt: Date.now(),
    });
    if (admission && (!previous || !(await verifyWorkspaceTransition(previous, checkpoint)))) {
      throw new Error("署名済みの参加要求と一致しません");
    }
    const grants = await createWorkspaceKeyGrants({
      workspaceKeyBytes: currentKeyBytes,
      checkpoint,
      approverDevice: identity,
      recipients: roster.recipients,
    });
    const payload: WorkspaceRotateBody = {
      rotationId,
      baseVersion,
      baseMetadata: workspace.metadata,
      metadata: requireValue(nextWorkspace.metadata),
      history: nextHistory,
      removedMembershipIds: removedIds,
      checkpoint,
      grants: grants.map(({ checkpoint: _checkpoint, ...grant }) => grant),
    };
    await stageWorkspaceRotation(
      store,
      { previous, staged, pendingRemovals: params.pendingRemovals, payload },
      assertScope,
    );
    return payload;
  } finally {
    currentKeyBytes.fill(0);
  }
}

async function assertLocalRotation(
  checkpoint: WorkspaceRotateBody["checkpoint"],
  workspace: Workspace,
  identity: NonNullable<Awaited<ReturnType<typeof loadDeviceIdentity>>>,
) {
  if (
    checkpoint.workspaceId !== workspace.id ||
    checkpoint.ownerId !== workspace.ownerId ||
    !checkpoint.recipients.some(
      (device) =>
        device.userId === workspace.ownerId &&
        device.deviceId === identity.deviceId &&
        device.keyFingerprint === identity.fingerprint,
    ) ||
    !(await verifyWorkspaceCheckpoint(checkpoint))
  ) {
    throw new Error("検証済みの共有鍵配布状態が一致しません");
  }
}

async function assertStagedRotation(
  staged: WorkspaceRotateBody,
  identity: NonNullable<Awaited<ReturnType<typeof loadDeviceIdentity>>>,
  options: {
    previous: WorkspaceCheckpoint | undefined;
    workspace: Workspace;
    removedIds: string[];
  },
) {
  const { previous, workspace, removedIds } = options;
  if (
    staged.checkpoint.ownerDeviceId !== identity.deviceId ||
    staged.checkpoint.ownerKeyFingerprint !== identity.fingerprint ||
    JSON.stringify(staged.removedMembershipIds) !== JSON.stringify(removedIds) ||
    !(await verifyWorkspaceCheckpoint(staged.checkpoint)) ||
    !(await verifyWorkspaceGrantSet(staged.checkpoint, staged.grants))
  ) {
    throw new Error("未確定の共有鍵更新候補を確認してください");
  }
  const validBase = previous
    ? await verifyWorkspaceTransition(previous, staged.checkpoint)
    : !workspace.grantRequired && typeof staged.checkpoint.previousCheckpointDigest !== "string";
  if (!validBase) throw new Error("未確定の共有鍵更新候補を確認してください");
}

async function buildOrReuseRotation(params: {
  store: LocalStore;
  bundle: KeyBundle;
  keys: Unlocked;
  workspace: Workspace;
  sessionDeviceId: string | undefined;
  removedIds: string[];
  approval?: WorkspaceRosterApproval;
  assertScope: () => void;
}): Promise<WorkspaceRotateBody> {
  const { store, workspace, sessionDeviceId } = params;
  const identity = await loadDeviceIdentity(store);
  if (!identity || identity.deviceId !== sessionDeviceId) {
    throw new Error("承認済み端末の鍵が見つかりません。この端末を再承認してください");
  }
  const baseVersion = workspace.keyVersion ?? 1;
  const previous = await loadConfirmedWorkspaceCheckpoint(store, workspace.id);
  if (previous) await assertLocalRotation(previous, workspace, identity);
  const staged = await loadStagedWorkspaceRotation(store, workspace.id);
  const pendingRemovals = await loadPendingWorkspaceRemovals(store, workspace.id);
  const removedIds = [
    ...new Set([...params.removedIds, ...pendingRemovals.membershipIds]),
  ].toSorted();
  if (staged?.baseVersion === baseVersion) {
    await assertStagedRotation(staged, identity, { previous, workspace, removedIds });
    const admission = staged.checkpoint.admission;
    if (JSON.stringify(admission) !== JSON.stringify(params.approval?.admission)) {
      throw new Error("未確定の操作と参加要求が異なります");
    }
    await assertAuthorizedRoster(
      previous,
      workspace,
      admission ? requireValue(previous) : staged.checkpoint,
      {
        removedIds,
        approval: params.approval,
        pendingDeviceIds: pendingRemovals.deviceIds,
      },
    );
    await stageWorkspaceRotation(
      store,
      { previous, staged, pendingRemovals, payload: staged },
      params.assertScope,
    );
    return staged;
  }
  return signAndStageRotation({
    ...params,
    removedIds,
    identity,
    previous,
    staged,
    pendingRemovals,
  });
}

export async function stopSharedWorkspace(params: {
  store: LocalStore;
  bundle: KeyBundle;
  keys: Unlocked;
  workspace: Workspace | undefined;
  sessionDeviceId: string | undefined;
  assertScope: () => void;
}) {
  const { store, bundle, keys, workspace, assertScope } = params;
  if (!workspace?.access || workspace.ownerId !== bundle.id) {
    throw new Error("共有を停止できるのは所有者だけです");
  }
  if (workspace.grantRequired) {
    const previous = await loadConfirmedWorkspaceCheckpoint(store, workspace.id);
    if (!previous) throw new Error("検証済みの参加資格がありません");
    return rotateSharedWorkspace({
      ...params,
      workspace,
      removedMembershipIds: previous.members
        .filter((member) => member.userId !== bundle.id)
        .map((member) => member.membershipId),
    });
  }
  if (await loadConfirmedWorkspaceCheckpoint(store, workspace.id)) {
    throw new Error("署名済みの共有鍵配布状態を確認してください");
  }
  const next = await rotateWorkspace(bundle, keys, workspace);
  assertScope();
  await reauthenticate(store);
  const remote = await publishWorkspace(next, assertScope, () =>
    api.v1.workspaces.stopSharing(workspace.id, {
      access: next.access,
      metadata: next.metadata,
      baseVersion: workspace.keyVersion ?? 1,
      history: next.history,
    }),
  );
  return { remote, checkpoint: undefined };
}

export async function rotateSharedWorkspace(params: {
  store: LocalStore;
  bundle: KeyBundle;
  keys: Unlocked;
  workspace: Workspace;
  sessionDeviceId: string | undefined;
  removedMembershipIds: string[];
  approval?: WorkspaceRosterApproval;
  assertScope: () => void;
}) {
  const { store, bundle, keys, workspace, sessionDeviceId, removedMembershipIds, assertScope } =
    params;
  if (!workspace.access || workspace.ownerId !== bundle.id || workspace.keyPending) {
    throw new Error("共有鍵を更新できるのは所有者だけです");
  }
  const removedIds = [...new Set(removedMembershipIds)].toSorted();
  await reauthenticate(store);
  assertScope();
  const staged = await buildOrReuseRotation({
    store,
    bundle,
    keys,
    workspace,
    sessionDeviceId,
    removedIds,
    approval: params.approval,
    assertScope,
  });
  assertScope();
  const remote = await publishWorkspaceRotation(store, staged, assertScope);
  return { remote, checkpoint: staged.checkpoint };
}

async function confirmWorkspaceRotation(
  store: LocalStore,
  payload: WorkspaceRotateBody,
  assertScope: () => void,
) {
  const { workspaceId, ownerDeviceId } = payload.checkpoint;
  const identity = await loadDeviceIdentity(store);
  const expected = payload.grants.find((grant) => grant.targetDeviceId === ownerDeviceId);
  if (!identity || identity.deviceId !== ownerDeviceId || !expected) return false;
  assertScope();
  const { challenge } = await api.v1.workspaces.grantOptions(workspaceId);
  const deviceProof = await buildDeviceProof(identity, "workspace-grant", challenge);
  assertScope();
  const { grant } = await api.v1.workspaces.claimGrant(workspaceId, { deviceProof });
  const { checkpoint, ...received } = grant;
  const [actualDigest, expectedDigest] = await Promise.all([
    workspaceCheckpointDigest(checkpoint),
    workspaceCheckpointDigest(payload.checkpoint),
  ]);
  assertScope();
  return (
    actualDigest === expectedDigest &&
    checkpoint.signature === payload.checkpoint.signature &&
    JSON.stringify(received) === JSON.stringify(expected)
  );
}

async function rejectedBaseMatches(
  store: LocalStore,
  payload: WorkspaceRotateBody,
  base: Workspace | undefined,
  assertScope: () => void,
) {
  if (base?.keyVersion !== payload.baseVersion) return false;
  const confirmed = await loadConfirmedWorkspaceCheckpoint(store, payload.checkpoint.workspaceId);
  if (!confirmed) return !base.grantRequired;
  if (base.history?.head.digest !== confirmed.historyDigest) return false;
  const identity = await loadDeviceIdentity(store);
  if (!identity) return false;
  const { challenge } = await api.v1.workspaces.grantOptions(base.id);
  const deviceProof = await buildDeviceProof(identity, "workspace-grant", challenge);
  assertScope();
  const { grant } = await api.v1.workspaces.claimGrant(base.id, { deviceProof });
  if (
    (await workspaceCheckpointDigest(grant.checkpoint)) !==
    (await workspaceCheckpointDigest(confirmed))
  ) {
    return false;
  }
  const opened = await openWorkspaceKeyGrant({
    grant,
    targetUserId: confirmed.ownerId,
    targetDevice: identity,
    pinnedOwnerKeyFingerprint: confirmed.ownerKeyFingerprint,
  });
  opened.rawKey.fill(0);
  assertScope();
  return true;
}

function publishedVersionMatches(workspace: Workspace, payload: WorkspaceRotateBody) {
  return (
    workspace.id === payload.checkpoint.workspaceId &&
    workspace.ownerId === payload.checkpoint.ownerId &&
    workspace.grantRequired &&
    workspace.keyVersion === payload.checkpoint.keyVersion &&
    workspace.history?.head.digest === payload.checkpoint.historyDigest
  );
}

async function publishWorkspaceRotation(
  store: LocalStore,
  payload: WorkspaceRotateBody,
  assertScope: () => void,
) {
  const { workspaceId } = payload.checkpoint;
  try {
    await api.v1.workspaces.rotate(workspaceId, payload);
  } catch (error) {
    const conflict = isApiErrorCode(error, "KEY_CONFLICT", 409);
    if (!conflict && !responseMayHaveBeenLost(error)) throw error;
    assertScope();
    const remote = await api.v1.workspaces.list().catch(() => null);
    assertScope();
    if (!remote?.some((workspace) => publishedVersionMatches(workspace, payload))) {
      const base = remote?.find((workspace) => workspace.id === workspaceId);
      if (
        conflict &&
        (await rejectedBaseMatches(store, payload, base, assertScope).catch(() => false))
      ) {
        await discardRejectedRotation(store, payload, assertScope);
      }
      throw error;
    }
    if (!(await confirmWorkspaceRotation(store, payload, assertScope).catch(() => false))) {
      throw error;
    }
    return remote;
  }
}
