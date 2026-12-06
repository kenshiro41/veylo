import { type KeyBundle, requireValue, type Workspace } from "@veylo/shared";

export function reconcileWorkspaces(list: Workspace[], cached: Workspace[]) {
  for (const workspace of list) {
    const previous = cached.find((w) => w.id === workspace.id);
    if ((workspace.keyVersion ?? 1) < (previous?.keyVersion ?? 1)) {
      throw new Error("鍵バージョンの巻き戻しを検出しました");
    }
  }
  const active = new Set(list.map((w) => w.id));
  return [
    ...list,
    ...cached.filter((w) => w.access && !active.has(w.id)).map((w) => ({ ...w, revoked: true })),
  ];
}

export function ensurePersonalWorkspace(bundle: KeyBundle, list: Workspace[]) {
  const personal = requireValue(bundle.vaults.find((vault) => vault.kind === "notes"));
  if (!list.some((w) => w.id === personal.id)) {
    list.unshift({ id: personal.id, ownerId: bundle.id, metadata: null });
  }
  if (list.some((w) => !w.access && (w.id !== personal.id || w.ownerId !== bundle.id))) {
    throw new Error("ワークスペースの識別情報が不正です");
  }
  return personal;
}

