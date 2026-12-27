import type { loadDeviceIdentity } from "@/application/devices/device-identity.client";
import {
  createWorkspaceKeyGrants,
  rotateWorkspaceForMembers,
  signWorkspaceCheckpoint,
  retiredWorkspaceDevices,
  verifyWorkspaceTransition,
  verifyOwnerResetTransition,
  workspaceCheckpointDigest,
  type Unlocked,
} from "@veylo/crypto";
import {
  WORKSPACE_GRANT_SUITE,
  type WorkspaceCheckpoint,
  type Workspace,
  type KeyBundle,
  requireValue,
} from "@veylo/shared";
import type { WorkspaceRotateBody } from "@veylo/shared/requests";
import type { LocalStore } from "@veylo/storage";
import { checkRotationRecovery, prepareRotationRecovery } from "./workspace-recovery.client";
import {
  appendAdmission,
  workspaceRotationRoster,
  assertAuthorizedRoster,
  type WorkspaceRosterApproval,
} from "./workspace-rotation-roster.client";
import { type WorkspaceRevocations, stageWorkspaceRotation } from "./workspace-trust.client";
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
  recoveryKey?: string;
  ownerReset?: true;
  assertScope: () => void;
};

async function approvedRoster(params: RotationParams) {
  const { store, workspace, identity, bundle, removedIds, previous, approval } = params;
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
  return roster;
}
export async function signAndStageRotation(params: RotationParams): Promise<WorkspaceRotateBody> {
  const { store, bundle, keys, workspace, identity, removedIds } = params;
  const { previous, staged, assertScope, approval } = params;
  const baseVersion = workspace.keyVersion ?? 1;
  const roster = await approvedRoster(params);
  const admission = approval?.admission;
  await checkRotationRecovery(workspace.id, baseVersion, params.recoveryKey);
  assertScope();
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
      migrationSignature: await migrationSignature(params),
      ownerReset: params.ownerReset,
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
    await verifyCandidate(params, checkpoint);
    const grants = await createWorkspaceKeyGrants({
      workspaceKeyBytes: currentKeyBytes,
      checkpoint,
      approverDevice: identity,
      recipients: roster.recipients,
    });
    const payload: WorkspaceRotateBody = {
      recovery: await prepareRotationRecovery(
        bundle,
        checkpoint,
        currentKeyBytes,
        params.recoveryKey,
      ),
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
      {
        previous: params.ownerReset ? undefined : previous,
        staged,
        pendingRemovals: params.pendingRemovals,
        payload,
      },
      assertScope,
    );
    return payload;
  } finally {
    currentKeyBytes.fill(0);
  }
}
async function migrationSignature({ store, workspace, previous }: RotationParams) {
  if (!previous || previous.suite === WORKSPACE_GRANT_SUITE) return;
  const signature = (await store.meta.get(`workspace-migration:${workspace.id}`))?.value;
  if (typeof signature !== "string") {
    throw new Error("移行を開始した所有者端末で共有鍵を更新してください");
  }
  return signature;
}

async function verifyCandidate(params: RotationParams, checkpoint: WorkspaceCheckpoint) {
  const { previous } = params;
  const admission = checkpoint.admission;
  if (
    (admission || checkpoint.migrationSignature) &&
    (!previous || !(await verifyWorkspaceTransition(previous, checkpoint)))
  ) {
    throw new Error("署名済みの参加要求と一致しません");
  }
  if (
    params.ownerReset &&
    (!previous || !params.recoveryKey || !(await verifyOwnerResetTransition(previous, checkpoint)))
  ) {
    throw new Error("所有者の復旧先を確認できません");
  }
}
