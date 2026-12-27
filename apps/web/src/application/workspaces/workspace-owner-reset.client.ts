import { reauthenticate } from "@/application/account/passkeys.client";
import { loadDeviceIdentity } from "@/application/devices/device-identity.client";
import { fetchKeyHistory } from "@/application/key-history.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import {
  recoverOwnerWorkspaceForRotation,
  workspaceCheckpointDigest,
  verifyOwnerResetTransition,
  verifyWorkspaceCheckpoint,
  verifyWorkspaceGrantSet,
} from "@veylo/crypto";
import { requireValue, type Workspace, type WorkspaceCheckpoint } from "@veylo/shared";
import type { VaultWorkspaces } from "./vault-workspaces.client";
import { signAndStageRotation } from "./workspace-rotation-stage.client";
import { publishWorkspaceRotation } from "./workspace-rotation.client";
import {
  loadConfirmedWorkspaceCheckpoint,
  loadStagedWorkspaceRotation,
  loadPendingWorkspaceRemovals,
} from "./workspace-trust.client";

async function ownerRoster(
  previous: WorkspaceCheckpoint,
  identity: NonNullable<Awaited<ReturnType<typeof loadDeviceIdentity>>>,
) {
  const member = requireValue(previous.members.find((m) => m.userId === previous.ownerId));
  const removedIds = previous.members
    .filter((m) => m.userId !== previous.ownerId)
    .map((m) => m.membershipId)
    .toSorted();
  const recipient = {
    ...member,
    deviceId: identity.deviceId,
    keyFingerprint: identity.fingerprint,
    signPublicKey: identity.signPublicKey,
    encryptPublicKey: identity.encryptPublicKey,
  };
  return {
    baseDigest: await workspaceCheckpointDigest(previous),
    removedIds,
    roster: { members: [member], recipients: [recipient] },
  };
}

export function createOwnerRecoveryActions(runtime: VaultRuntime, actions: VaultWorkspaces) {
  async function code(workspaceId: string) {
    const store = runtime.requireStore();
    const checkpoint = requireValue(await loadConfirmedWorkspaceCheckpoint(store, workspaceId));
    if (checkpoint.workspaceId !== workspaceId || !(await verifyWorkspaceCheckpoint(checkpoint))) {
      throw new Error("この端末の共有鍵を確認できません");
    }
    return workspaceCheckpointDigest(checkpoint);
  }
  async function restore(workspaceId: string, confirmedDigest: string, recoveryKey: string) {
    actions.requireWorkspaceCloud();
    await actions.updateWorkspaces(() =>
      restoreOwner(runtime, actions, { workspaceId, confirmedDigest, recoveryKey }),
    );
  }
  return { code, restore };
}
type ResetInput = { workspaceId: string; confirmedDigest: string; recoveryKey: string };
async function restoreOwner(runtime: VaultRuntime, actions: VaultWorkspaces, input: ResetInput) {
  const { workspaceId, recoveryKey } = input;
  const store = runtime.requireStore();
  const assertScope = actions.workspaceScope(store);
  const { session, workspaces, bundle: current } = useVault.getState();
  const bundle = requireValue(current);
  const workspace = requireValue(workspaces.find((w) => w.id === workspaceId));
  const identity = requireValue(await loadDeviceIdentity(store));
  if (
    !workspace.keyPending ||
    !workspace.rotationPending ||
    workspace.ownerId !== bundle.id ||
    !workspace.grantRequired ||
    identity.deviceId !== session?.deviceId ||
    (await loadConfirmedWorkspaceCheckpoint(store, workspaceId))
  ) {
    throw new Error("失効後の所有者端末で復旧してください");
  }
  await reauthenticate(store);
  assertScope();
  const { previous, recovered } = await recoverKeys(runtime, workspace, input);
  try {
    assertScope();
    const approval = await ownerRoster(previous, identity);
    const staged = await loadStagedWorkspaceRotation(store, workspaceId);
    if (
      staged &&
      (!staged.recovery ||
        staged.checkpoint.ownerKeyFingerprint !== identity.fingerprint ||
        !(await verifyOwnerResetTransition(previous, staged.checkpoint)) ||
        !(await verifyWorkspaceGrantSet(staged.checkpoint, staged.grants)))
    ) {
      throw new Error("未確定の共有鍵更新候補を確認してください");
    }
    const payload =
      staged ??
      (await signAndStageRotation({
        ...recovered,
        store,
        bundle,
        identity,
        previous,
        recoveryKey,
        approval,
        ownerReset: true,
        pendingRemovals: await loadPendingWorkspaceRemovals(store, workspaceId),
        removedIds: approval.removedIds,
        assertScope,
        staged,
      }));
    assertScope();
    const remote = await publishWorkspaceRotation(store, payload, assertScope);
    assertScope();
    await actions.loadWorkspaces(true, remote, payload.checkpoint);
    return workspaceId;
  } finally {
    recovered.keys.clear();
  }
}
async function recoverKeys(
  runtime: VaultRuntime,
  workspace: Workspace,
  { workspaceId, recoveryKey, confirmedDigest }: ResetInput,
) {
  const store = runtime.requireStore();
  const bundle = requireValue(useVault.getState().bundle);
  const previous = await api.v1.workspaces.checkpoint(
    workspaceId,
    requireValue(workspace.keyVersion),
  );
  const wrap = requireValue(
    (await api.v1.workspaces.recovery()).find((row) => row.workspaceId === workspaceId),
  );
  if (
    wrap.checkpointDigest !== confirmedDigest ||
    wrap.keyVersion !== workspace.keyVersion ||
    wrap.recoveryVersion !== (bundle.passkeyAccess?.recoveryVersion ?? 1)
  ) {
    throw new Error("共有鍵の復旧照合コードが一致しません");
  }
  const history = fetchKeyHistory(store, {
    kind: "workspace",
    page: api.v1.workspaces.history,
  });
  const recovered = await recoverOwnerWorkspaceForRotation(
    { bundle, checkpoint: previous, recoveryKey, confirmedDigest },
    wrap.wrappedKey,
    history.load,
    { workspace, personalKeys: runtime.keys },
  );
  return { previous, recovered };
}
