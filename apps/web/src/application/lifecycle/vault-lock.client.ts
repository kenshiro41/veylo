import { type VaultTransitions } from "@/application/lifecycle/vault-transitions.client";
import { type PageSession } from "@/application/pages/page-session.client";
import { type VaultSync } from "@/application/sync/vault-sync.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";

type Dependencies = {
  documents: Pick<PageSession, "clearPages">;
  sync: Pick<VaultSync, "resetSyncQueue">;
  transition: Pick<VaultTransitions, "releaseEditor" | "retainEditor">;
};

const set = useVault.setState;
const unsavedWarning =
  "保存できていない変更がありました。ロックにより保存前の内容は破棄されました。保存済みデータを確認してください。";

export function finishVaultLock(runtime: VaultRuntime, actions: Dependencies, keepEditor: boolean) {
  const unsaved = runtime.dirtyPages.size;
  runtime.generation++;
  actions.sync.resetSyncQueue();
  runtime.keys.clear();
  runtime.sealedVak = undefined;
  actions.documents.clearPages();
  const release = keepEditor
    ? (actions.transition.retainEditor(runtime.lockGeneration), undefined)
    : actions.transition.releaseEditor();
  const locked = Boolean(useVault.getState().bundle || useVault.getState().pendingKeys);
  set({
    phase: locked ? "locked" : "setup",
    accountDisplayName: undefined,
    accountAvatarUrl: undefined,
    profileSyncStatus: undefined,
    items: [],
    selected: null,
    conflicts: 0,
    workspaces: [],
    workspaceId: null,
    approvalNotice: undefined,
    // A BFCache restore may lock again before the user has seen the first warning.
    error: unsaved || useVault.getState().error === unsavedWarning ? unsavedWarning : "",
  });
  window.dispatchEvent(new Event("veylo:locked"));
  return release;
}
