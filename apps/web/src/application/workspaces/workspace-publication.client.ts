import * as v from "valibot";
import { api, ApiError } from "@veylo/api-client";
import { requireValue, type Workspace, workspaceSchema } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

export async function rememberWorkspace(
  store: LocalStore,
  workspace: Workspace,
  cached: Workspace[],
  assertScope: () => void,
) {
  assertScope();
  await store.meta.put({
    key: "workspaces",
    value: [...cached.filter((entry) => entry.id !== workspace.id), workspace],
  });
}

function responseMayHaveBeenLost(error: unknown) {
  return (
    error instanceof TypeError ||
    error instanceof SyntaxError ||
    (error instanceof DOMException && error.name === "TimeoutError") ||
    (error instanceof ApiError && (error.status === 408 || error.status >= 500))
  );
}

export async function publishWorkspace(
  candidate: Workspace,
  assertScope: () => void,
  write: () => Promise<void>,
) {
  assertScope();
  try {
    await write();
  } catch (error) {
    if (!responseMayHaveBeenLost(error)) throw error;
    assertScope();
    const remote = await api.v1.workspaces.list().catch(() => null);
    assertScope();
    const access = requireValue(candidate.access);
    if (
      !remote?.some(
        (w) =>
          w.id === candidate.id &&
          w.ownerId === candidate.ownerId &&
          (w.keyVersion ?? 1) === (candidate.keyVersion ?? 1) &&
          w.access?.vaultId === access.vaultId &&
          w.access.keyVersion === access.keyVersion &&
          w.access.wrappedKey.iv === access.wrappedKey.iv &&
          w.access.wrappedKey.data === access.wrappedKey.data,
      )
    )
      throw error;
    return remote;
  }
  assertScope();
}

export function reconcileWorkspaces(list: Workspace[], cached: Workspace[]) {
  for (const workspace of list) {
    const previous = cached.find((w) => w.id === workspace.id);
    if ((workspace.keyVersion ?? 1) < (previous?.keyVersion ?? 1))
      throw new Error("鍵バージョンの巻き戻しを検出しました");
  }
  const active = new Set(list.map((w) => w.id));
  return [
    ...list,
    ...cached.filter((w) => w.access && !active.has(w.id)).map((w) => ({ ...w, revoked: true })),
  ];
}

export async function persistRemoteWorkspaces(
  store: LocalStore,
  workspaces: (Workspace & { name: string })[],
  list: Workspace[],
) {
  await store.meta.put({
    key: "workspaces",
    value: v.parse(v.array(workspaceSchema), [...workspaces, ...list.filter((w) => w.revoked)]),
  });
}
