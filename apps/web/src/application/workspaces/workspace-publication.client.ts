import * as v from "valibot";
import { api, ApiError } from "@veylo/api-client";
import {
  decryptWorkspaceName,
  encryptWorkspaceName,
  itemKey,
  previousWorkspaceNameKeys,
  type Unlocked,
} from "@veylo/crypto";
import { type KeyBundle, requireValue, type Workspace, workspaceSchema } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

function workspaceNameVersion(bundle: KeyBundle, workspace: Workspace) {
  return workspace.access
    ? (workspace.keyVersion ?? 1)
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
  if (pending.access || pending.ownerId !== bundle.id) {
    throw new Error("ワークスペースの識別情報が不正です");
  }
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
    ) {
      await store.meta.delete("workspaceNamePending");
    }
  });
}

export async function cachedWorkspaceList(store: LocalStore) {
  return v.parse(v.array(workspaceSchema), (await store.meta.get("workspaces"))?.value ?? []);
}

export async function saveWorkspaceName(
  store: LocalStore,
  {
    workspace,
    bundle,
    keys,
    name,
    publish,
    assertScope,
  }: {
    workspace: Workspace;
    bundle: KeyBundle;
    keys: Unlocked;
    name: string;
    publish: boolean;
    assertScope: () => void;
  },
) {
  const keyVersion = workspaceNameVersion(bundle, workspace);
  const metadata = await encryptWorkspaceName(
    itemKey(keys, { vaultId: workspace.id, keyVersion }),
    workspace.id,
    name,
  );
  const encrypted = { ...v.parse(workspaceSchema, workspace), metadata };
  if (publish) {
    assertScope();
    await api.v1.workspaces.update(workspace.id, { metadata, keyVersion });
    assertScope();
    if (!workspace.access) await store.meta.delete("workspaceNamePending");
  } else {
    await store.meta.put({ key: "workspaceNamePending", value: encrypted });
  }
  const list = await cachedWorkspaceList(store);
  await store.meta.put({
    key: "workspaces",
    value: [...list.filter((w) => w.id !== workspace.id), encrypted],
  });
}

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
    ) {
      throw error;
    }
    return remote;
  }
  assertScope();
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
