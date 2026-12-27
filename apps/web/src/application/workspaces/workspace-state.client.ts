import { readKeyHistory } from "@/application/key-history.client";
import { type PageSession } from "@/application/pages/page-session.client";
import { type VaultReading } from "@/application/pages/vault-reading.client";
import { isWorkspaceReadOnly, type VaultRuntime, useVault } from "@/application/vault-state.client";
import { type Unlocked, type WorkspaceHistoryReader } from "@veylo/crypto";
import { type KeyBundle, type Workspace } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";
import { unlockAndNameWorkspaces } from "./workspace-grant-claim.client";
import { ensurePersonalWorkspace } from "./workspace-list.client";

type Dependencies = {
  documents: Pick<PageSession, "clearPages">;
  reading: Pick<VaultReading, "refresh">;
};

export async function loadWorkspaceState(
  bundle: KeyBundle,
  currentKeys: Unlocked,
  list: Workspace[],
  options: { cached?: Workspace[]; store: LocalStore; load?: WorkspaceHistoryReader },
) {
  const cached = options.cached ?? [];
  const store = options.store;
  const personal = ensurePersonalWorkspace(bundle, list);
  const { workspaces, namesFailed } = await unlockAndNameWorkspaces({
    bundle,
    currentKeys,
    list,
    cached,
    loadHistory: options.load ?? readKeyHistory(store),
  });
  const selected = useVault.getState().workspaceId ?? (await store.meta.get("workspaceId"))?.value;
  return {
    workspaces,
    workspaceId: workspaces.find((w) => w.id === selected)?.id ?? personal.id,
    ...(namesFailed
      ? { error: "一部のワークスペース名を復号できません。所有者に確認してください" }
      : {}),
  };
}

export async function flushBeforeAccessChange(
  runtime: VaultRuntime,
  state: Parameters<typeof isWorkspaceReadOnly>[0],
) {
  const current = useVault.getState();
  if (!current.workspaceId) return;
  const version = (scope: typeof state) =>
    scope.workspaces.find((w) => w.id === scope.workspaceId)?.keyVersion ?? 1;
  if (
    current.workspaceId === state.workspaceId &&
    isWorkspaceReadOnly(current) === isWorkspaceReadOnly(state) &&
    version(current) === version(state)
  ) {
    return;
  }
  window.dispatchEvent(new Event("veylo:flush"));
  // Revocation interrupts unrelated operations such as reordering. Only wait for
  // edits that need to reach the old workspace's encrypted outbox.
  if (current.workspaceId === state.workspaceId) {
    await runtime.drainStorageWork();
    return;
  }
  while (runtime.pendingPageSave) {
    await runtime.pendingPageSave.catch(() => {});
    window.dispatchEvent(new Event("veylo:flush"));
  }
}

export function resetPagesForWorkspace(
  runtime: VaultRuntime,
  actions: Dependencies,
  state: Parameters<typeof isWorkspaceReadOnly>[0],
): boolean {
  const current = useVault.getState();
  if (current.workspaceId !== state.workspaceId) {
    const unsaved = runtime.dirtyPages.size;
    const error = "共有が解除され、端末に保存できなかった変更は破棄されました。";
    runtime.generation++;
    actions.documents.clearPages();
    useVault.setState({
      items: [],
      selected: null,
      ...(unsaved ? { error } : {}),
    });
    return false;
  }
  const sameRole = isWorkspaceReadOnly(current) === isWorkspaceReadOnly(state);
  if (sameRole || runtime.dirtyPages.size) return false;
  runtime.generation++;
  actions.documents.clearPages(false);
  useVault.setState({ items: [] });
  return true;
}

export async function refreshResetWorkspacePages(runtime: VaultRuntime, actions: Dependencies) {
  const { workspaceId } = useVault.getState();
  if (!workspaceId || !runtime.keys.has(workspaceId)) {
    useVault.setState({ selected: null });
    return;
  }
  await actions.reading.refresh();
  const after = useVault.getState();
  if (after.selected && !after.items.some((item) => item.id === after.selected)) {
    useVault.setState({ selected: after.items.at(0)?.id ?? null });
  }
}
