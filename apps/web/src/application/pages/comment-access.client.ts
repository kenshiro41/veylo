import type { VaultState } from "@/application/vault-state.client";
import { workspaceAllowsWrites } from "@/application/workspaces/workspace-drafts.client";

export function commentWorkspace(state: VaultState) {
  const workspace = state.workspaces.find((entry) => entry.id === state.workspaceId);
  if (
    state.phase !== "open" ||
    !state.bundle ||
    state.bundle.id !== state.accountId ||
    state.pendingLogout ||
    state.deviceRevoked ||
    !workspace ||
    workspace.revoked ||
    (!workspace.access && !workspace.grantRequired)
  ) {
    return;
  }
  return workspace;
}

export function canComment(state: VaultState) {
  const workspace = commentWorkspace(state);
  return Boolean(
    workspace &&
    workspaceAllowsWrites(workspace) &&
    (workspace.ownerId === state.accountId || workspace.role === "editor"),
  );
}
