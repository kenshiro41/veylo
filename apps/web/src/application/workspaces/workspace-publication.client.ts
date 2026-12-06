import * as v from "valibot";
import { type fetchKeyHistory, writeKeyHistory } from "@/application/key-history.client";
import { api, ApiError } from "@veylo/api-client";
import {
  decryptWorkspaceName,
  encryptWorkspaceName,
  itemKey,
  previousWorkspaceNameKeys,
  type Unlocked,
} from "@veylo/crypto";
import {
  type KeyBundle,
  requireValue,
  type Workspace,
  type WorkspaceAccess,
  workspaceSchema,
} from "@veylo/shared";
import { type KeyHistoryHead, type KeyHistorySegment } from "@veylo/shared/key-history";
import { type LocalStore } from "@veylo/storage";

const sharedGeneration = (workspace: Workspace) => workspace.keyVersion ?? 1;

export function workspaceNameVersion(bundle: KeyBundle, workspace: Workspace) {
  return workspace.access
    ? sharedGeneration(workspace)
    : requireValue(bundle.vaults.find(({ id, kind }) => id === workspace.id && kind === "notes"))
        .keyVersion;
}

export async function publishPendingWorkspaceName(
  store: LocalStore,
  bundle: KeyBundle,
  keys: Unlocked,
  assertScope: () => void,
) {
  const row = await store.meta.get("workspaceNamePending");
  if (!row) return;
  const pending = v.parse(workspaceSchema, row.value);
  if (pending.access || pending.ownerId !== bundle.id)
    throw new Error("ワークスペースの識別情報が不正です");
  const keyVersion = workspaceNameVersion(bundle, pending);
  const key = itemKey(keys, { vaultId: pending.id, keyVersion });
  const name = await decryptWorkspaceName(
    key,
    pending,
    previousWorkspaceNameKeys(keys, bundle, pending),
  );
  const metadata = await encryptWorkspaceName(key, pending.id, name);
  assertScope();
  await api.v1.workspaces.update(pending.id, { metadata, keyVersion });
  await store.transaction("rw", store.meta, async () => {
    if (
      JSON.stringify((await store.meta.get("workspaceNamePending"))?.value) ===
      JSON.stringify(row.value)
    )
      await store.meta.delete("workspaceNamePending");
  });
}

export async function rememberWorkspace(
  store: LocalStore,
  workspace: Workspace,
  assertScope: () => void,
  history: KeyHistorySegment[] = [],
) {
  await store.transaction("rw", store.meta, async () => {
    assertScope();
    const cached = v.parse(
      v.array(workspaceSchema),
      (await store.meta.get("workspaces"))?.value ?? [],
    );
    assertWorkspaceGeneration(
      workspace,
      cached.find(({ id }) => id === workspace.id),
    );
    await writeKeyHistory(store, workspace.history ? [...history, workspace.history] : history);
    await store.meta.put({
      key: "workspaces",
      value: [...cached.filter((entry) => entry.id !== workspace.id), workspace],
    });
    assertScope();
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

function matchesPublication(workspace: Workspace, candidate: Workspace) {
  const actual = workspace.access;
  const expected = requireValue(candidate.access);
  if (!actual || workspace.id !== candidate.id || workspace.ownerId !== candidate.ownerId)
    return false;
  return (
    sharedGeneration(workspace) === sharedGeneration(candidate) &&
    workspace.history?.head.digest === candidate.history?.head.digest &&
    matchesWorkspaceAccess(actual, expected)
  );
}

function matchesWorkspaceAccess(actual: WorkspaceAccess, expected: WorkspaceAccess) {
  return (
    actual.vaultId === expected.vaultId &&
    actual.keyVersion === expected.keyVersion &&
    actual.wrappedKey.iv === expected.wrappedKey.iv &&
    actual.wrappedKey.data === expected.wrappedKey.data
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
    if (!remote?.some((workspace) => matchesPublication(workspace, candidate))) throw error;
    return remote;
  }
  assertScope();
}

function assertWorkspaceGeneration(workspace: Workspace, previous: Workspace | undefined) {
  if (!previous) return;
  const generation = sharedGeneration(workspace);
  const known = sharedGeneration(previous);
  if (generation < known || (previous.history && !workspace.history))
    throw new Error("鍵バージョンの巻き戻しを検出しました");
  if (generation === known && workspace.history?.head.digest !== previous.history?.head.digest)
    throw new Error("鍵履歴の差し替えを検出しました");
}

export function reconcileWorkspaces(list: Workspace[], cached: Workspace[]) {
  for (const workspace of list)
    assertWorkspaceGeneration(
      workspace,
      cached.find((w) => w.id === workspace.id),
    );
  const active = new Set(list.map((w) => w.id));
  return [
    ...list,
    ...cached.filter((w) => w.access && !active.has(w.id)).map((w) => ({ ...w, revoked: true })),
  ];
}

function assertWorkspaceHistoryContinues(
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
    )
      throw new Error("鍵履歴の差し替えを検出しました");
  }
}

export async function persistRemoteWorkspaces(
  store: LocalStore,
  workspaces: Workspace[],
  {
    list,
    cached,
    history,
    isCurrent,
  }: {
    list: Workspace[];
    cached: Workspace[];
    history?: ReturnType<typeof fetchKeyHistory>;
    isCurrent: () => boolean;
  },
) {
  if (!history) return;
  assertWorkspaceHistoryContinues(list, cached, history.visited);
  const next = v.parse(v.array(workspaceSchema), [...workspaces, ...list.filter((w) => w.revoked)]);
  await store.transaction("rw", store.meta, async () => {
    const current = v.parse(
      v.array(workspaceSchema),
      (await store.meta.get("workspaces"))?.value ?? [],
    );
    if (!isCurrent() || JSON.stringify(current) !== JSON.stringify(cached))
      throw new Error("ワークスペースが更新されました。同期してからもう一度お試しください");
    await writeKeyHistory(store, [
      ...history.used,
      ...next.flatMap(({ history: segment }) => (segment ? [segment] : [])),
    ]);
    await store.meta.put({ key: "workspaces", value: next });
    if (!isCurrent()) throw new Error("保管庫はロックされています");
  });
}
