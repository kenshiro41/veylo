import { type KeyBundle, requireValue, type Workspace } from "@veylo/shared";
import { type KeyHistoryHead } from "@veylo/shared/key-history";

export const sharedGeneration = (workspace: Workspace) => workspace.keyVersion ?? 1;

export function assertWorkspaceGeneration(workspace: Workspace, previous: Workspace | undefined) {
  if (!previous) return;
  const generation = sharedGeneration(workspace);
  const known = sharedGeneration(previous);
  if (generation < known || (previous.history && !workspace.history)) {
    throw new Error("鍵バージョンの巻き戻しを検出しました");
  }
  if (generation === known && workspace.history?.head.digest !== previous.history?.head.digest) {
    throw new Error("鍵履歴の差し替えを検出しました");
  }
}

export function reconcileWorkspaces(list: Workspace[], cached: Workspace[]) {
  for (const workspace of list) {
    const previous = cached.find((w) => w.id === workspace.id);
    assertWorkspaceGeneration(workspace, previous);
    if (previous?.grantRequired && !workspace.grantRequired) {
      throw new Error("ワークスペースの鍵配布方式が以前の状態に戻りました");
    }
  }
  const active = new Set(list.map((w) => w.id));
  return [
    ...list,
    ...cached.filter((w) => w.access && !active.has(w.id)).map((w) => ({ ...w, revoked: true })),
  ];
}

export function assertWorkspaceHistoryContinues(
  list: Workspace[],
  cached: Workspace[],
  visited: (id: string, head: KeyHistoryHead) => boolean,
) {
  for (const previous of cached) {
    if (!previous.history) continue;
    const next = list.find(({ id }) => id === previous.id);
    if (
      next?.history &&
      next.history.head.keyVersion > previous.history.head.keyVersion &&
      !visited(previous.id, previous.history.head)
    ) {
      throw new Error("鍵履歴の差し替えを検出しました");
    }
  }
}

export function ensurePersonalWorkspace(bundle: KeyBundle, list: Workspace[]) {
  const personal = requireValue(bundle.vaults.find((vault) => vault.kind === "notes"));
  if (!list.some((w) => w.id === personal.id)) {
    list.unshift({ id: personal.id, ownerId: bundle.id, metadata: null });
  }
  if (
    list.some(
      (w) => !w.access && !w.grantRequired && (w.id !== personal.id || w.ownerId !== bundle.id),
    )
  ) {
    throw new Error("ワークスペースの識別情報が不正です");
  }
  return personal;
}

export function preservePendingWorkspaces(cached: Workspace[], current: Workspace[]) {
  const pending = current.filter(({ keyPending }) => keyPending);
  return [
    ...cached.filter(({ id }) => !pending.some((workspace) => workspace.id === id)),
    ...pending,
  ];
}
