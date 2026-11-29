import * as v from "valibot";
import { ApiError, api } from "@veylo/api-client";
import { type LocalStore } from "@veylo/storage";

export const PENDING_ROTATION_KEY = "pendingRotation";

export const PENDING_ROTATION_UNVERIFIED_MESSAGE =
  "前回の鍵更新の結果を確認できません。オンライン状態で再ログインまたは同期してから保管庫を開いてください";

const pendingRotationSchema = v.object({
  baseVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  vaultId: v.string(),
  nextKeyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  nextAccessKeyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
});

export type PendingRotation = v.InferOutput<typeof pendingRotationSchema>;

export async function readPendingRotation(store: LocalStore): Promise<PendingRotation | undefined> {
  const raw = (await store.meta.get(PENDING_ROTATION_KEY))?.value;
  if (raw === undefined) return undefined;
  return v.parse(pendingRotationSchema, raw);
}

export async function writePendingRotation(store: LocalStore, pending: PendingRotation) {
  await store.meta.put({ key: PENDING_ROTATION_KEY, value: pending });
}

export async function clearPendingRotation(store: LocalStore) {
  await store.meta.delete(PENDING_ROTATION_KEY);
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

export async function reconcilePendingRotation(
  store: LocalStore,
  connectKeys: () => Promise<void>,
  assertSameScope: () => void,
) {
  if (!(await readPendingRotation(store))) return;
  if (!navigator.onLine) throw new Error(PENDING_ROTATION_UNVERIFIED_MESSAGE);
  try {
    await connectKeys();
  } catch {
    throw new Error(PENDING_ROTATION_UNVERIFIED_MESSAGE);
  }
  assertSameScope();
  if (await readPendingRotation(store)) throw new Error(PENDING_ROTATION_UNVERIFIED_MESSAGE);
}

export async function dispatchTrackedKeyUpdate(params: {
  store: LocalStore;
  pending: PendingRotation;
  body: Parameters<typeof api.v1.keys.update>[0];
  signal: AbortSignal;
  canDispatch: () => boolean;
  trackStorageWork: <T>(work: () => Promise<T>) => Promise<T>;
}): Promise<number> {
  const { store, pending, body, signal, canDispatch, trackStorageWork } = params;
  if (!canDispatch()) throw new Error("保管庫はロックされています");
  await trackStorageWork(async () => {
    if (!canDispatch()) throw new Error("保管庫はロックされています");
    await writePendingRotation(store, pending);
  });
  if (!canDispatch()) {
    await trackStorageWork(() => clearPendingRotation(store));
    throw new Error("保管庫はロックされています");
  }
  try {
    const result = await api.v1.keys.update(body, signal);
    return result.version;
  } catch (error) {
    if (isDefiniteRotationRejection(error)) {
      await trackStorageWork(() => clearPendingRotation(store));
    }
    throw error;
  }
}
