import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  PENDING_ROTATION_KEY,
  PENDING_ROTATION_UNVERIFIED_MESSAGE,
  assertPendingRotationResolved,
  clearPendingRotationIfTerminal,
  dispatchTrackedKeyUpdate,
  parsePendingRotation,
  readPendingRotation,
  reconcilePendingRotationUnderLock,
  writePendingRotation,
} from "@/application/lifecycle/pending-rotation.client";
import { ApiError, api } from "@veylo/api-client";
import { type KeyBundle, type KeyResponse } from "@veylo/shared";
import { type LocalStore, createAccountStore, deleteAllAccountStores } from "@veylo/storage";

let store: LocalStore;

const TEST_ACCOUNT_ID = "0195a000-0000-7000-8000-000000000001";

const samplePending = {
  operationId: "op-1",
  baseVersion: 2,
  vaultId: TEST_ACCOUNT_ID,
  nextKeyVersion: 3,
  nextAccessKeyVersion: 2,
};

const sampleBundle: KeyBundle = {
  v: 1,
  id: TEST_ACCOUNT_ID,
  kdf: null,
  vaults: [],
};

const sampleKeyResponse = (version: number): KeyResponse => ({
  version,
  bundle: sampleBundle,
});

const trackStorageWork = <T>(work: () => Promise<T>) => work();

const sampleUpdateBody: Parameters<typeof api.v1.keys.update>[0] = {
  bundle: sampleBundle,
  baseVersion: 2,
  nextAccessKeyVersion: 2,
};

beforeEach(async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  await deleteAllAccountStores();
  store = createAccountStore(TEST_ACCOUNT_ID);
  await store.open();
});

afterEach(async () => {
  store.close();
  await deleteAllAccountStores();
  vi.restoreAllMocks();
});

it("parses, reads, writes, asserts, and clears pending rotation records", async () => {
  expect(parsePendingRotation(undefined)).toBeUndefined();
  expect(parsePendingRotation(samplePending)).toStrictEqual(samplePending);
  expect(() => parsePendingRotation({ operationId: 123 })).toThrow("Invalid type");

  expect(await readPendingRotation(store)).toBeUndefined();
  await assertPendingRotationResolved(store, undefined);
  expect(await clearPendingRotationIfTerminal(store, 5)).toBe(false);

  await writePendingRotation(store, samplePending);
  expect(await readPendingRotation(store)).toStrictEqual(samplePending);

  // Version not advanced yet -> fails assert & does not clear terminal
  await expect(assertPendingRotationResolved(store, undefined)).rejects.toThrow(
    PENDING_ROTATION_UNVERIFIED_MESSAGE,
  );
  await expect(assertPendingRotationResolved(store, 2)).rejects.toThrow(
    PENDING_ROTATION_UNVERIFIED_MESSAGE,
  );
  expect(await clearPendingRotationIfTerminal(store, 2)).toBe(false);

  // Version advanced -> clears record
  expect(await clearPendingRotationIfTerminal(store, 3)).toBe(true);
  expect(await readPendingRotation(store)).toBeUndefined();

  await writePendingRotation(store, samplePending);
  await assertPendingRotationResolved(store, 3);
  expect(await readPendingRotation(store)).toBeUndefined();
});

it("reconciles pending rotation under lock across offline, aborted, fence-failure, and success paths", async () => {
  const releaseEditor = vi.fn().mockResolvedValue(undefined);
  const acquireEditor = vi.fn().mockResolvedValue({ acquired: true, owner: Symbol("owner") });
  const connectKeys = vi.fn().mockResolvedValue(undefined);
  const assertSameScope = vi.fn();

  const makeActions = (abortController: AbortController) => ({
    runLifecycleTransition: async (
      _epoch: number,
      work: (ctx: { signal: AbortSignal }) => Promise<void>,
    ) => work({ signal: abortController.signal }),
    acquireEditor,
    releaseEditor,
    connectKeys,
  });

  // No pending rotation -> returns immediately without entering transition
  await reconcilePendingRotationUnderLock(
    store,
    1,
    makeActions(new AbortController()),
    assertSameScope,
  );
  expect(acquireEditor).not.toHaveBeenCalled();

  await writePendingRotation(store, samplePending);

  // Offline -> throws unverified and releases editor lock
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await expect(
    reconcilePendingRotationUnderLock(
      store,
      1,
      makeActions(new AbortController()),
      assertSameScope,
    ),
  ).rejects.toThrow(PENDING_ROTATION_UNVERIFIED_MESSAGE);
  expect(releaseEditor).toHaveBeenCalledTimes(1);

  // Aborted before reconcile -> throws locked error
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  const preAborted = new AbortController();
  preAborted.abort();
  await expect(
    reconcilePendingRotationUnderLock(store, 1, makeActions(preAborted), assertSameScope),
  ).rejects.toThrow("保管庫はロックされています");

  // Remote version did not advance -> throws unverified
  const fenceSpy = vi.spyOn(api.v1.keys, "fence").mockResolvedValueOnce(sampleKeyResponse(2));
  await expect(
    reconcilePendingRotationUnderLock(
      store,
      1,
      makeActions(new AbortController()),
      assertSameScope,
    ),
  ).rejects.toThrow(PENDING_ROTATION_UNVERIFIED_MESSAGE);

  // Fence rejects while aborted -> throws locked error
  const abortDuringFence = new AbortController();
  fenceSpy.mockImplementationOnce(async () => {
    abortDuringFence.abort();
    throw new Error("aborted");
  });
  await expect(
    reconcilePendingRotationUnderLock(store, 1, makeActions(abortDuringFence), assertSameScope),
  ).rejects.toThrow("保管庫はロックされています");

  // Fence succeeds but connectKeys throws -> wraps as unverified
  fenceSpy.mockResolvedValueOnce(sampleKeyResponse(3));
  connectKeys.mockRejectedValueOnce(new Error("connect failed"));
  await expect(
    reconcilePendingRotationUnderLock(
      store,
      1,
      makeActions(new AbortController()),
      assertSameScope,
    ),
  ).rejects.toThrow(PENDING_ROTATION_UNVERIFIED_MESSAGE);

  // Fence & connectKeys succeed but pending key still present -> throws unverified
  fenceSpy.mockResolvedValueOnce(sampleKeyResponse(3));
  connectKeys.mockResolvedValueOnce(undefined);
  await expect(
    reconcilePendingRotationUnderLock(
      store,
      1,
      makeActions(new AbortController()),
      assertSameScope,
    ),
  ).rejects.toThrow(PENDING_ROTATION_UNVERIFIED_MESSAGE);

  // Fence & connectKeys succeed and clear pending key -> resolves cleanly
  fenceSpy.mockResolvedValueOnce(sampleKeyResponse(3));
  connectKeys.mockImplementationOnce(async () => {
    await store.meta.delete(PENDING_ROTATION_KEY);
  });
  await reconcilePendingRotationUnderLock(
    store,
    1,
    makeActions(new AbortController()),
    assertSameScope,
  );
  expect(await readPendingRotation(store)).toBeUndefined();
});

it("tracks key update dispatch, clears on definite 4xx rejection, and retains on 409/500", async () => {
  const controller = new AbortController();

  // Blocked before start
  await expect(
    dispatchTrackedKeyUpdate({
      store,
      pending: {
        baseVersion: 2,
        vaultId: TEST_ACCOUNT_ID,
        nextKeyVersion: 3,
        nextAccessKeyVersion: 2,
      },
      body: sampleUpdateBody,
      signal: controller.signal,
      canDispatch: () => false,
      trackStorageWork,
    }),
  ).rejects.toThrow("保管庫はロックされています");

  // Blocked after write -> rolls back pending record
  let calls = 0;
  await expect(
    dispatchTrackedKeyUpdate({
      store,
      pending: {
        baseVersion: 2,
        vaultId: TEST_ACCOUNT_ID,
        nextKeyVersion: 3,
        nextAccessKeyVersion: 2,
      },
      body: sampleUpdateBody,
      signal: controller.signal,
      canDispatch: () => {
        calls += 1;
        return calls <= 2;
      },
      trackStorageWork,
    }),
  ).rejects.toThrow("保管庫はロックされています");
  expect(await readPendingRotation(store)).toBeUndefined();

  // Definite 400 ApiError -> clears pending record and rethrows
  const updateSpy = vi
    .spyOn(api.v1.keys, "update")
    .mockRejectedValueOnce(new ApiError(400, "bad request"));
  const onPersisted = vi.fn();
  await expect(
    dispatchTrackedKeyUpdate({
      store,
      pending: {
        baseVersion: 2,
        vaultId: TEST_ACCOUNT_ID,
        nextKeyVersion: 3,
        nextAccessKeyVersion: 2,
      },
      body: sampleUpdateBody,
      signal: controller.signal,
      canDispatch: () => true,
      trackStorageWork,
      onPersisted,
    }),
  ).rejects.toThrow("API: 400");
  expect(onPersisted).toHaveBeenCalledTimes(1);
  expect(await readPendingRotation(store)).toBeUndefined();

  // 409 Conflict -> retains pending record so reconcile can verify outcome
  updateSpy.mockRejectedValueOnce(new ApiError(409, "conflict"));
  await expect(
    dispatchTrackedKeyUpdate({
      store,
      pending: {
        baseVersion: 2,
        vaultId: TEST_ACCOUNT_ID,
        nextKeyVersion: 3,
        nextAccessKeyVersion: 2,
      },
      body: sampleUpdateBody,
      signal: controller.signal,
      canDispatch: () => true,
      trackStorageWork,
    }),
  ).rejects.toThrow("API: 409");
  expect(await readPendingRotation(store)).toBeDefined();

  // Success -> returns updated version
  updateSpy.mockResolvedValueOnce({ version: 3 });
  const version = await dispatchTrackedKeyUpdate({
    store,
    pending: {
      baseVersion: 2,
      vaultId: TEST_ACCOUNT_ID,
      nextKeyVersion: 3,
      nextAccessKeyVersion: 2,
    },
    body: sampleUpdateBody,
    signal: controller.signal,
    canDispatch: () => true,
    trackStorageWork,
  });
  expect(version).toBe(3);
});
