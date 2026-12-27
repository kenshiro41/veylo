import { VaultRuntime, useVault } from "@/application/vault-state.client";

export const runtime = new VaultRuntime();

let lastWorkspaceId = useVault.getState().workspaceId;
let lastAccountId = useVault.getState().accountId;
useVault.subscribe((state) => {
  if (
    state.phase !== "open" ||
    state.workspaceId !== lastWorkspaceId ||
    state.accountId !== lastAccountId
  ) {
    runtime.pageSearchIndex.clear();
    runtime.pageBacklinkIndex.clear();
  }
  lastWorkspaceId = state.workspaceId;
  lastAccountId = state.accountId;
});
