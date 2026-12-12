import { readKeyHistory } from "@/application/key-history.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { isWorkspaceReadOnly, type VaultRuntime, useVault } from "@/application/vault-state.client";
import { type Unlocked, type WorkspaceHistoryReader } from "@veylo/crypto";
import { type KeyBundle, type Workspace } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";
import { ensurePersonalWorkspace } from "./workspace-list.client";
import { unlockAndNameWorkspaces } from "./workspace-grant-claim.client";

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

export async function flushBeforeRoleChange(
  runtime: VaultRuntime,
  actions: VaultActions,
  state: Parameters<typeof isWorkspaceReadOnly>[0],
) {
  const current = useVault.getState();
  if (
    current.workspaceId !== state.workspaceId ||
    isWorkspaceReadOnly(current) === isWorkspaceReadOnly(state)
  ) {
    return;
  }
  window.dispatchEvent(new Event("veylo:flush"));
  await runtime.writes.catch(actions.report);
}
export function resetPagesForWorkspace(
  runtime: VaultRuntime,
  actions: VaultActions,
  state: Parameters<typeof isWorkspaceReadOnly>[0],
) {
  const current = useVault.getState();
  if (current.workspaceId !== state.workspaceId) {
    runtime.generation++;
    actions.clearPages();
    useVault.setState({ items: [], selected: null });
    return;
  }
  if (
    isWorkspaceReadOnly(current) === isWorkspaceReadOnly(state) ||
    runtime.dirtyPages.size
  ) {
    return;
  }
  runtime.generation++;
  actions.clearPages(false);
  useVault.setState({ items: [] });
}
