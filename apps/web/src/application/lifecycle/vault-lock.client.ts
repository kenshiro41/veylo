import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";

const set = useVault.setState;
const unsavedWarning =
  "保存できていない変更がありました。ロックにより保存前の内容は破棄されました。保存済みデータを確認してください。";

export function finishVaultLock(
  runtime: VaultRuntime,
  actions: Pick<VaultActions, "resetSyncQueue" | "clearPages" | "retainEditor" | "releaseEditor">,
  keepEditor: boolean,
) {
  const unsaved = runtime.dirtyPages.size;
  runtime.generation++;
  actions.resetSyncQueue();
  runtime.keys.clear();
  runtime.sealedVak = undefined;
  actions.clearPages();
  const release = keepEditor
    ? (actions.retainEditor(runtime.lockGeneration), undefined)
    : actions.releaseEditor();
  const locked = Boolean(useVault.getState().bundle || useVault.getState().pendingKeys);
  set({
    phase: locked ? "locked" : "setup",
    accountDisplayName: undefined,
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
