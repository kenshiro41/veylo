import { expect, it, vi } from "vite-plus/test";
import { EDITOR_LOCK_HELD_MESSAGE } from "@/application/lifecycle/editor-lock.client";
import { VaultRuntime } from "@/application/vault-state.client";
import {
  activeStore,
  backup,
  closeAccountStore,
  deleteLocalData,
  generateRecoveryKey,
  initialize,
  lockVault,
  openAccountStore,
  openVault,
  restore,
  rotate,
  save,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../../../../../packages/core/src/index";
import { requireValue } from "../../../../../packages/shared/src/index";
import {
  accountStoreExists,
  deleteAllAccountStores,
  readAccountRegistry,
} from "../../../../../packages/storage/src/index";
import {
  createDeferred,
  holdExternalEditorLock,
  isEditorLockAvailable,
  createOpenedLocalVault,
  registerLockHooks,
} from "./editor-lock.fixture";

vi.mock(
  "@simplewebauthn/browser",
  async () => (await import("@/application/account/passkey-mock")).webauthn,
);

registerLockHooks();

function spyAbortMetaGetKey(
  store: NonNullable<ReturnType<typeof activeStore>>,
  targetKey: string,
  message: string,
) {
  const started = createDeferred();
  const gate = createDeferred();
  const originalMetaGet = store.meta.get.bind(store.meta);
  vi.spyOn(store.meta, "get").mockImplementation((key) =>
    originalMetaGet(key).then(async (row) => {
      if (typeof key === "string" && key === targetKey) {
        started.resolve();
        await gate.promise;
        throw new Error(message);
      }
      return row;
    }),
  );
  return { started, gate };
}

function spyPauseMetaDeleteOnce(
  store: NonNullable<ReturnType<typeof activeStore>>,
  targetKey: string,
) {
  const started = createDeferred();
  const gate = createDeferred();
  const originalMetaDelete = store.meta.delete.bind(store.meta);
  const deleteSpy = vi.spyOn(store.meta, "delete").mockImplementation((key) => {
    if (key !== targetKey) return originalMetaDelete(key);
    deleteSpy.mockRestore();
    return originalMetaDelete(key).then(async (result) => {
      started.resolve();
      await gate.promise;
      return result;
    });
  });
  return { started, gate };
}

it("serializes overlapping restore and openVault so a failing restore never tears down an open vault or its lock", async () => {
  const recovery = await createOpenedLocalVault();
  const item = createItem();
  item.title = "backed up page";
  await save(item);
  const { text: exported } = await backup(recovery);
  await lockVault();

  // Case 1: openVault succeeds while a failing restore overlaps at the same lock generation.
  const openFirst = openVault(recovery);
  const invalidRestore = restore("not valid json", recovery).then(
    () => undefined,
    (error: unknown) => error,
  );
  await openFirst;
  expect(await invalidRestore).toBeInstanceOf(Error);
  expect(useVault.getState().phase).toBe("open");
  expect(await isEditorLockAvailable()).toBe(false);

  // Case 2: restore fails during commit while openVault overlaps; openVault runs cleanly afterwards.
  await lockVault();
  const store = requireValue(activeStore());
  vi.spyOn(store.items, "get").mockRejectedValueOnce(new Error("restore disk failure"));

  const failingRestore = restore(exported, recovery).then(
    () => undefined,
    (error: unknown) => error,
  );
  const overlappingOpen = openVault(recovery);
  expect(await failingRestore).toBeInstanceOf(Error);
  await overlappingOpen;

  expect(useVault.getState().phase).toBe("open");
  expect(await isEditorLockAvailable()).toBe(false);
  expect(useVault.getState().items.some((entry) => entry.id === item.id)).toBe(true);
});

it("preserves an existing account DB and outbox when restore is rejected by an external editor lock", async () => {
  const recovery = await createOpenedLocalVault();
  const accountId = requireValue(useVault.getState().accountId);
  const item = createItem();
  item.title = "existing outbox item";
  await save(item);
  const { text: exported } = await backup(recovery);
  const initialQueueCount = await requireValue(activeStore()).queue.count();
  expect(initialQueueCount).toBeGreaterThan(0);

  // Simulate another tab on the setup gate (store closed in this runtime, existing DB on disk).
  await lockVault(false, false);
  closeAccountStore();
  useVault.reset({ phase: "setup" });

  const external = holdExternalEditorLock();
  await external.acquired;
  try {
    await expect(restore(exported, recovery)).rejects.toThrow(EDITOR_LOCK_HELD_MESSAGE);
    expect(await accountStoreExists(accountId)).toBe(true);
    expect(await isEditorLockAvailable()).toBe(false);
  } finally {
    external.release();
    await external.done;
  }

  // Reopen the existing account DB and verify items and outbox are untouched.
  const reopenedStore = await openAccountStore(accountId);
  expect(await reopenedStore.queue.count()).toBe(initialQueueCount);
  await openVault(recovery);
  expect(useVault.getState().items.find((entry) => entry.id === item.id)?.title).toBe(
    "existing outbox item",
  );
});

it("waits for a canceled prior transition to finish rolling back before starting a new-generation unlock", async () => {
  const recovery = await createOpenedLocalVault();
  const item = createItem();
  item.title = "safe across generations";
  await save(item);
  const { text: exported } = await backup(recovery);
  await lockVault();

  const store = requireValue(activeStore());
  const restoreBlocked = createDeferred();
  const restoreStarted = createDeferred();
  const originalItemGet = store.items.get.bind(store.items);
  vi.spyOn(store.items, "get").mockImplementationOnce((key) =>
    originalItemGet(key).then(async () => {
      restoreStarted.resolve();
      await restoreBlocked.promise;
      throw new Error("delayed restore failure");
    }),
  );

  const failingRestore = restore(exported, recovery).then(
    () => undefined,
    (error: unknown) => error,
  );
  await restoreStarted.promise;

  // Advance generation via lockVault while old restore is still mutating storage:
  // veylo-editor must remain held (blocking external contexts) and new unlock must wait until rollback finishes.
  const locking = lockVault(false, false);
  let newUnlockSettled = false;
  const newUnlock = openVault(recovery).then(() => (newUnlockSettled = true));
  await Promise.resolve();
  expect(newUnlockSettled).toBe(false);
  expect(await isEditorLockAvailable()).toBe(false);

  restoreBlocked.resolve();
  expect(await failingRestore).toBeInstanceOf(Error);
  await Promise.all([locking, newUnlock]);

  expect(useVault.getState().phase).toBe("open");
  expect(await isEditorLockAvailable()).toBe(false);
  expect(useVault.getState().items.find((entry) => entry.id === item.id)?.title).toBe(
    "safe across generations",
  );
});

it("serializes key rotation with concurrent unlock so rotation rollback never collides with another transition", async () => {
  const recovery = await createOpenedLocalVault();
  const store = requireValue(activeStore());

  const { started: rotationStarted, gate: rotationGate } = spyAbortMetaGetKey(
    store,
    "localPasskeys",
    "simulated rotation abort",
  );

  const vaultId = requireValue(useVault.getState().bundle).vaults[0].id;
  const rotating = rotate(vaultId, generateRecoveryKey()).then(
    () => undefined,
    (error: unknown) => error,
  );
  await rotationStarted.promise;

  // Attempt concurrent unlock while rotate holds veylo-editor inside runLifecycleTransition.
  let openDone = false;
  const concurrentOpen = openVault(recovery).then(() => (openDone = true));
  await Promise.resolve();
  expect(openDone).toBe(false);

  rotationGate.resolve();
  expect(await rotating).toBeInstanceOf(Error);
  await concurrentOpen;

  expect(useVault.getState().phase).toBe("open");
  expect(await isEditorLockAvailable()).toBe(false);
});

it("keeps veylo-editor held during newly-created DB rollback when lockVault interrupts restore", async () => {
  const recovery = await createOpenedLocalVault();
  const accountId = requireValue(useVault.getState().accountId);
  const item = createItem();
  item.title = "fresh restore item";
  await save(item);
  const { text: exported } = await backup(recovery);

  // Start from an empty browser with no DB for this accountId.
  await lockVault(false, false);
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset({ phase: "setup" });
  expect(await accountStoreExists(accountId)).toBe(false);

  // Pause inside restoreMissing's real IndexedDB write after openRestoreStore created the new DB.
  const writeStarted = createDeferred();
  const writeGate = createDeferred();
  const openStoreSpy = vi.spyOn(VaultRuntime.prototype, "openStore");
  openStoreSpy.mockImplementationOnce(async function (this: VaultRuntime, id) {
    openStoreSpy.mockRestore();
    const store = await this.openStore(id);
    const originalPut = store.revisions.put.bind(store.revisions);
    vi.spyOn(store.revisions, "put").mockImplementationOnce((record, key) =>
      originalPut(record, key).then(async (result) => {
        writeStarted.resolve();
        await writeGate.promise;
        return result;
      }),
    );
    return store;
  });

  const interruptedRestore = restore(exported, recovery).then(
    () => undefined,
    (error: unknown) => error,
  );
  await writeStarted.promise;
  expect(await accountStoreExists(accountId)).toBe(true);

  // lockVault cancels restore immediately, but MUST hold veylo-editor until deleteAccountStore rollback completes.
  const locking = lockVault(false, false);
  await Promise.resolve();
  expect(await isEditorLockAvailable()).toBe(false);

  writeGate.resolve();
  expect(await interruptedRestore).toBeInstanceOf(Error);
  await locking;

  expect(await isEditorLockAvailable()).toBe(true);
  expect(await accountStoreExists(accountId)).toBe(false);
  expect(readAccountRegistry().activeAccountId).toBeNull();
  expect(readAccountRegistry().accounts.some((entry) => entry.id === accountId)).toBe(false);

  // Restarting after rollback must stay on setup and must not recreate a ghost DB.
  await initialize();
  expect(useVault.getState().phase).toBe("setup");
  expect(await accountStoreExists(accountId)).toBe(false);
});

it("keeps openLocalPages inside the shared lifecycle transition so a delayed refresh failure never destroys a concurrent restore", async () => {
  const recovery = await createOpenedLocalVault();
  const item = createItem();
  item.title = "restored after failed refresh";
  await save(item);
  const { text: exported } = await backup(recovery);
  await lockVault();

  const store = requireValue(activeStore());
  const refreshStarted = createDeferred();
  const refreshGate = createDeferred();
  const originalItemsByVault = store.itemsByVault.bind(store);
  vi.spyOn(store, "itemsByVault").mockImplementationOnce((vaultId) =>
    originalItemsByVault(vaultId).then(async () => {
      refreshStarted.resolve();
      await refreshGate.promise;
      throw new Error("delayed refresh failure");
    }),
  );

  const failingOpen = openVault(recovery).then(
    () => undefined,
    (error: unknown) => error,
  );
  await refreshStarted.promise;

  // Start restore at the same lock generation while openLocalPages is paused; restore must wait.
  let restoreFinished = false;
  const concurrentRestore = restore(exported, recovery).then(() => (restoreFinished = true));
  await Promise.resolve();
  expect(restoreFinished).toBe(false);

  refreshGate.resolve();
  expect(await failingOpen).toBeInstanceOf(Error);
  await concurrentRestore;

  expect(useVault.getState().phase).toBe("open");
  expect(await isEditorLockAvailable()).toBe(false);
  expect(useVault.getState().items.find((entry) => entry.id === item.id)?.title).toBe(
    "restored after failed refresh",
  );
});

it("rolls back to locked and releases veylo-editor immediately when refresh fails after loadWorkspaces", async () => {
  const recovery = await createOpenedLocalVault();
  await lockVault();

  const store = requireValue(activeStore());
  const originalItemsByVault = store.itemsByVault.bind(store);
  vi.spyOn(store, "itemsByVault").mockImplementationOnce((vaultId) =>
    originalItemsByVault(vaultId).then(() => {
      throw new Error("refresh failure after loadWorkspaces");
    }),
  );

  await expect(openVault(recovery)).rejects.toThrow("refresh failure after loadWorkspaces");
  expect(useVault.getState()).toMatchObject({
    phase: "locked",
    items: [],
    workspaces: [],
    workspaceId: null,
  });
  expect(await isEditorLockAvailable()).toBe(true);
});

it("keeps veylo-editor held until active storage work finishes during deleteLocalData teardown", async () => {
  const recovery = await createOpenedLocalVault();
  const accountId = requireValue(useVault.getState().accountId);
  const item = createItem();
  item.title = "teardown test item";
  await save(item);
  const { text: exported } = await backup(recovery);
  await lockVault(false, false);
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset({ phase: "setup" });

  const writeStarted = createDeferred();
  const writeGate = createDeferred();
  const openStoreSpy = vi.spyOn(VaultRuntime.prototype, "openStore");
  openStoreSpy.mockImplementationOnce(async function (this: VaultRuntime, id) {
    openStoreSpy.mockRestore();
    const store = await this.openStore(id);
    const originalPut = store.revisions.put.bind(store.revisions);
    vi.spyOn(store.revisions, "put").mockImplementationOnce((record, key) =>
      originalPut(record, key).then(async (result) => {
        writeStarted.resolve();
        await writeGate.promise;
        return result;
      }),
    );
    return store;
  });

  const restoring = restore(exported, recovery).then(
    () => undefined,
    (error: unknown) => error,
  );
  await writeStarted.promise;
  expect(await accountStoreExists(accountId)).toBe(true);

  // Trigger deleteLocalData while restore is inside its real DB write; external lock must stay held.
  const deleting = deleteLocalData();
  await Promise.resolve();
  expect(await isEditorLockAvailable()).toBe(false);

  writeGate.resolve();
  expect(await restoring).toBeInstanceOf(Error);
  await deleting;

  expect(useVault.getState().phase).toBe("setup");
  expect(await accountStoreExists(accountId)).toBe(false);
  expect(await isEditorLockAvailable()).toBe(true);
});

it("keeps veylo-editor held during pending saveKeyBundle commit when lockVault interrupts activateVault", async () => {
  const recovery = await createOpenedLocalVault();
  const store = requireValue(activeStore());
  const bundle = requireValue(useVault.getState().bundle);
  await lockVault();

  await store.meta.put({ key: "pendingKeys", value: { bundle, version: 1 } });
  const { started: txStarted, gate: txGate } = spyPauseMetaDeleteOnce(store, "pendingKeys");

  const opening = openVault(recovery).then(
    () => undefined,
    (error: unknown) => error,
  );
  await txStarted.promise;

  const locking = lockVault(false, false);
  await Promise.resolve();
  expect(await isEditorLockAvailable()).toBe(false);

  txGate.resolve();
  expect(await opening).toBeInstanceOf(Error);
  await locking;

  expect(useVault.getState().phase).toBe("locked");
  expect(await isEditorLockAvailable()).toBe(true);
});
