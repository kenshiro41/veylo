import * as v from "valibot";
import { type EditorLockLease } from "@/application/lifecycle/editor-lock.client";
import { ApiError, api } from "@veylo/api-client";
import { type KeyResponse } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

export const PENDING_ROTATION_KEY = "pendingRotation";

export const PENDING_ROTATION_UNVERIFIED_MESSAGE =
  "前回の鍵更新の結果を確認できません。オンライン状態で再ログインまたは同期してから保管庫を開いてください";

const pendingRotationSchema = v.object({
  operationId: v.string(),
  baseVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  vaultId: v.string(),
  nextKeyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  nextAccessKeyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
});

export type PendingRotation = v.InferOutput<typeof pendingRotationSchema>;

export function parsePendingRotation(raw: unknown): PendingRotation | undefined {
  if (raw === undefined) return undefined;
  return v.parse(pendingRotationSchema, raw);
}

export async function readPendingRotation(store: LocalStore): Promise<PendingRotation | undefined> {
  return parsePendingRotation((await store.meta.get(PENDING_ROTATION_KEY))?.value);
}

export async function writePendingRotation(store: LocalStore, pending: PendingRotation) {
  await store.meta.put({ key: PENDING_ROTATION_KEY, value: pending });
}

export async function clearPendingRotationIfMatches(store: LocalStore, operationId: string) {
  await store.transaction("rw", store.meta, async () => {
    const current = await readPendingRotation(store);
    if (current?.operationId === operationId) {
      await store.meta.delete(PENDING_ROTATION_KEY);
    }
  });
}

export function isDefiniteRotationRejection(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 409
  );
}

async function fenceRemoteKeys(
  baseVersion: number,
  assertSameScope: () => void,
  signal?: AbortSignal,
): Promise<KeyResponse> {
  try {
    const remote = await api.v1.keys.fence({ baseVersion }, signal);
    assertSameScope();
    if (signal?.aborted) throw new Error("保管庫はロックされています");
    if (remote.version <= baseVersion) throw new Error(PENDING_ROTATION_UNVERIFIED_MESSAGE);
    return remote;
  } catch (error) {
    assertSameScope();
    if (signal?.aborted) throw new Error("保管庫はロックされています", { cause: error });
    throw new Error(PENDING_ROTATION_UNVERIFIED_MESSAGE, { cause: error });
  }
}

export async function reconcilePendingRotation(
  store: LocalStore,
  connectKeys: (prefetched?: KeyResponse) => Promise<void>,
  assertSameScope: () => void,
  signal?: AbortSignal,
) {
  const pending = await readPendingRotation(store);
  if (!pending) return;
  if (!navigator.onLine) throw new Error(PENDING_ROTATION_UNVERIFIED_MESSAGE);
  const remote = await fenceRemoteKeys(pending.baseVersion, assertSameScope, signal);
  try {
    await connectKeys(remote);
  } catch (error) {
    throw new Error(PENDING_ROTATION_UNVERIFIED_MESSAGE, { cause: error });
  }
  assertSameScope();
  if (await readPendingRotation(store)) throw new Error(PENDING_ROTATION_UNVERIFIED_MESSAGE);
}

export async function reconcilePendingRotationUnderLock(
  store: LocalStore,
  epoch: number,
  actions: {
    runLifecycleTransition: (
      epoch: number,
      target: { kind: "reconcile" },
      work: (context: { signal: AbortSignal }) => Promise<void>,
    ) => Promise<void>;
    acquireEditor: (epoch: number) => Promise<EditorLockLease | null>;
    releaseEditor: (owner?: symbol) => Promise<void>;
    connectKeys: (prefetched?: KeyResponse) => Promise<void>;
  },
  assertSameScope: () => void,
) {
  if (!(await readPendingRotation(store))) return;
  await actions.runLifecycleTransition(epoch, { kind: "reconcile" }, async ({ signal }) => {
    assertSameScope();
    let lockLease: EditorLockLease | null = null;
    try {
      lockLease = await actions.acquireEditor(epoch);
      assertSameScope();
      if (signal.aborted) throw new Error("保管庫はロックされています");
      await reconcilePendingRotation(store, actions.connectKeys, assertSameScope, signal);
    } finally {
      if (lockLease?.acquired) await actions.releaseEditor(lockLease.owner);
    }
  });
}

export async function dispatchTrackedKeyUpdate(params: {
  store: LocalStore;
  pending: Omit<PendingRotation, "operationId">;
  body: Parameters<typeof api.v1.keys.update>[0];
  signal: AbortSignal;
  canDispatch: () => boolean;
  trackStorageWork: <T>(work: () => Promise<T>) => Promise<T>;
  onPersisted?: () => void;
}): Promise<number> {
  const { store, pending, body, signal, canDispatch, trackStorageWork, onPersisted } = params;
  const operationId = crypto.randomUUID();
  if (!canDispatch()) throw new Error("保管庫はロックされています");
  await trackStorageWork(async () => {
    if (!canDispatch()) throw new Error("保管庫はロックされています");
    await writePendingRotation(store, { ...pending, operationId });
    if (!canDispatch()) {
      await clearPendingRotationIfMatches(store, operationId);
      throw new Error("保管庫はロックされています");
    }
  });
  onPersisted?.();
  if (!canDispatch()) throw new Error("保管庫はロックされています");
  try {
    const result = await api.v1.keys.update(body, signal);
    return result.version;
  } catch (error) {
    if (isDefiniteRotationRejection(error) && canDispatch()) {
      await trackStorageWork(async () => {
        if (canDispatch()) await clearPendingRotationIfMatches(store, operationId);
      });
    }
    throw error;
  }
}

export async function assertPendingRotationResolved(
  store: LocalStore,
  version: number | undefined,
) {
  const pending = await readPendingRotation(store);
  if (!pending) return;
  if (version === undefined || version <= pending.baseVersion) {
    throw new Error(PENDING_ROTATION_UNVERIFIED_MESSAGE);
  }
  await store.meta.delete(PENDING_ROTATION_KEY);
}

export async function clearPendingRotationIfTerminal(
  store: LocalStore,
  remoteVersion: number,
): Promise<boolean> {
  const pending = parsePendingRotation((await store.meta.get(PENDING_ROTATION_KEY))?.value);
  if (pending && remoteVersion > pending.baseVersion) {
    await store.meta.delete(PENDING_ROTATION_KEY);
    return true;
  }
  return false;
}
