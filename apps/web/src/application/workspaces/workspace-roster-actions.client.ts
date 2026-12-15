import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import { requireValue } from "@veylo/shared";
import { type VaultWorkspaces } from "./vault-workspaces.client";
import {
  previewWorkspaceRosterChange as previewRosterChange,
  type WorkspaceRoleChange,
} from "./workspace-rotation-roster.client";
import { loadConfirmedWorkspaceCheckpoint } from "./workspace-trust.client";

export function createWorkspaceRosterActions(
  runtime: VaultRuntime,
  workspacesActions: VaultWorkspaces,
) {
  async function preview(
    workspaceId: string,
    roleChange?: WorkspaceRoleChange,
    removedIds?: string[],
  ) {
    workspacesActions.requireWorkspaceCloud();
    const store = runtime.requireStore();
    const state = useVault.getState();
    const workspace = requireValue(state.workspaces.find((w) => w.id === workspaceId));
    if (workspace.ownerId !== state.bundle?.id) {
      throw new Error("所有者だけが参加資格を変更できます");
    }
    return previewRosterChange(store, workspace, {
      sessionDeviceId: state.session?.deviceId,
      assertScope: workspacesActions.workspaceScope(store),
      roleChange,
      removedIds,
    });
  }

  async function departed(workspaceId: string) {
    const store = runtime.requireStore();
    const state = useVault.getState();
    const workspace = requireValue(state.workspaces.find((w) => w.id === workspaceId));
    workspacesActions.requireWorkspaceCloud();
    if (workspace.ownerId !== state.bundle?.id || !workspace.rotationPending) {
      throw new Error("共有鍵の更新待ち状態ではありません");
    }
    const checkpoint = requireValue(await loadConfirmedWorkspaceCheckpoint(store, workspaceId));
    if (
      checkpoint.keyVersion !== workspace.keyVersion ||
      checkpoint.historyDigest !== workspace.history?.head.digest
    ) {
      throw new Error("検証済みの参加資格がありません");
    }
    const members = await api.v1.workspaces.members.list(workspaceId);
    if (runtime.store !== store || useVault.getState().session !== state.session) {
      throw new Error("クラウドセッションが切り替わりました");
    }
    const currentIds = new Set(members.map(({ id }) => id));
    return checkpoint.members.filter(
      (member) => member.userId !== workspace.ownerId && !currentIds.has(member.membershipId),
    );
  }

  return { preview, departed };
}
