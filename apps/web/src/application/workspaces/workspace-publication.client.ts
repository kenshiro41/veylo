import * as v from "valibot";
import { type fetchKeyHistory, writeKeyHistory } from "@/application/key-history.client";
import { api, ApiError } from "@veylo/api-client";
import {
  decryptWorkspaceName,
  encryptWorkspaceName,
  itemKey,
  previousWorkspaceNameKeys,
  type Unlocked,
  workspaceCheckpointDigest,
} from "@veylo/crypto";
import {
  type KeyBundle,
  requireValue,
  type Workspace,
  type WorkspaceAccess,
  type WorkspaceCheckpoint,
  workspaceSchema,
} from "@veylo/shared";
import { type KeyHistorySegment } from "@veylo/shared/key-history";
import { type LocalStore } from "@veylo/storage";
import {
  assertWorkspaceGeneration,
  assertWorkspaceHistoryContinues,
  sharedGeneration,
} from "./workspace-list.client";
import {
  commitVerifiedWorkspaceCheckpoint,
  type VerifiedWorkspaceCheckpoint,
} from "./workspace-trust.client";

function workspaceNameVersion(bundle: KeyBundle, workspace: Workspace) {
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
  }
  await store.transaction("rw", store.meta, async () => {
    const list = await cachedWorkspaceList(store);
    if (!publish) {
      await store.meta.put({ key: "workspaceNamePending", value: encrypted });
    }
    await store.meta.put({
      key: "workspaces",
      value: [...list.filter((w) => w.id !== workspace.id), encrypted],
    });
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

export function responseMayHaveBeenLost(error: unknown) {
  return (
    error instanceof TypeError ||
    error instanceof SyntaxError ||
    (error instanceof DOMException && error.name === "TimeoutError") ||
    (error instanceof ApiError && (error.status === 408 || error.status >= 500))
  );
}

export async function departSharedWorkspace(params: {
  store: LocalStore;
  bundleId: string;
  sessionUserId: string | undefined;
  workspace: Workspace | undefined;
  workspaceId: string;
  membershipId: string;
  assertSaved: () => void;
  reauthenticate: (store: LocalStore) => Promise<unknown>;
  assertScope: () => void;
}) {
  const {
    store,
    bundleId,
    sessionUserId,
    workspace,
    workspaceId,
    membershipId,
    assertSaved,
    reauthenticate,
    assertScope,
  } = params;
  if (
    sessionUserId !== bundleId ||
    (!workspace?.access && !workspace?.grantRequired) ||
    workspace.ownerId === bundleId ||
    workspace.membershipId !== membershipId
  ) {
    throw new Error("ワークスペースの参加状態が変わりました");
  }
  assertSaved();
  await reauthenticate(store);
  assertScope();
  const list = await publishWorkspaceDeparture(store, workspaceId, membershipId, assertScope);
  assertScope();
  return list;
}

async function publishWorkspaceDeparture(
  store: LocalStore,
  workspaceId: string,
  membershipId: string,
  assertScope: () => void,
) {
  try {
    await api.v1.workspaces.members.leave(workspaceId, membershipId);
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 404) && !responseMayHaveBeenLost(error)) {
      throw error;
    }
    assertScope();
    const remote = await api.v1.workspaces.list().catch(() => null);
    if (!remote || remote.some((w) => w.id === workspaceId && w.membershipId === membershipId)) {
      throw error;
    }
    return remote;
  }
  // A successful DELETE already establishes the change if the browser goes offline.
  assertScope();
  return (await cachedWorkspaceList(store)).filter(({ id }) => id !== workspaceId);
}

function matchesPublication(workspace: Workspace, candidate: Workspace) {
  const actual = workspace.access;
  const expected = requireValue(candidate.access);
  if (
    !actual ||
    workspace.id !== candidate.id ||
    workspace.ownerId !== candidate.ownerId ||
    (candidate.membershipId && workspace.membershipId !== candidate.membershipId)
  ) {
    return false;
  }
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
    actual.membershipId === expected.membershipId &&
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

async function assertExpectedCheckpoint(
  expected: WorkspaceCheckpoint,
  ready: Workspace[],
  verified: Map<string, VerifiedWorkspaceCheckpoint>,
) {
  const accepted = verified.get(expected.workspaceId)?.next;
  if (
    !accepted ||
    !ready.some((workspace) => workspace.id === expected.workspaceId) ||
    (await workspaceCheckpointDigest(accepted)) !== (await workspaceCheckpointDigest(expected))
  ) {
    throw new Error("共有鍵の確定応答を検証できません");
  }
}

function assertSignedHistory(
  ready: Workspace[],
  verified: Map<string, VerifiedWorkspaceCheckpoint>,
  visited: ReturnType<typeof fetchKeyHistory>["visited"],
) {
  for (const workspace of ready) {
    const confirmation = verified.get(workspace.id);
    if (!confirmation) continue;
    for (const checkpoint of confirmation.chain.slice(0, -1)) {
      if (
        !visited(workspace.id, {
          keyVersion: checkpoint.keyVersion,
          digest: checkpoint.historyDigest,
        })
      ) {
        throw new Error("共有鍵の署名履歴と暗号化鍵履歴が一致しません");
      }
    }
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
    verified,
    expected,
  }: {
    list: Workspace[];
    cached: Workspace[];
    history?: ReturnType<typeof fetchKeyHistory>;
    isCurrent: () => boolean;
    verified: Map<string, VerifiedWorkspaceCheckpoint>;
    expected?: WorkspaceCheckpoint;
  },
) {
  if (!history) return;
  const pending = new Set(workspaces.filter((w) => w.keyPending).map((w) => w.id));
  const ready = workspaces.filter((w) => !pending.has(w.id));
  if (expected) await assertExpectedCheckpoint(expected, ready, verified);
  assertWorkspaceHistoryContinues(ready, cached, history.visited);
  assertSignedHistory(ready, verified, history.visited);
  const next = v.parse(v.array(workspaceSchema), [
    ...ready,
    ...cached.filter((w) => pending.has(w.id)),
    ...list.filter((w) => w.revoked),
  ]);
  await store.transaction("rw", store.meta, async () => {
    const current = v.parse(
      v.array(workspaceSchema),
      (await store.meta.get("workspaces"))?.value ?? [],
    );
    if (!isCurrent() || JSON.stringify(current) !== JSON.stringify(cached)) {
      throw new Error("ワークスペースが更新されました。同期してからもう一度お試しください");
    }
    await writeKeyHistory(store, [
      ...history.used.filter(({ vaultId }) => !pending.has(vaultId)),
      ...next.flatMap(({ history: segment }) => (segment ? [segment] : [])),
    ]);
    for (const workspace of ready) {
      const checkpoint = verified.get(workspace.id);
      if (checkpoint) await commitVerifiedWorkspaceCheckpoint(store, checkpoint);
    }
    await store.meta.put({ key: "workspaces", value: next });
    if (!isCurrent()) throw new Error("保管庫はロックされています");
  });
}
