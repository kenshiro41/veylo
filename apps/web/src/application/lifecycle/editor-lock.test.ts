import * as v from "valibot";
import { afterEach, assert, expect, it, vi } from "vite-plus/test";
import { passkey } from "@/application/account/passkey-mock";
vi.mock("@simplewebauthn/browser", async () => {
  const mock = await import("@/application/account/passkey-mock");
  return {
    startRegistration: mock.passkey.registration,
    startAuthentication: mock.passkey.authentication,
  };
});
import { subscribeBrowserLifecycle } from "@/application/lifecycle/browser-lifecycle.client";
import {
  EDITOR_LOCK_HELD_MESSAGE,
  EditorLockManager,
} from "@/application/lifecycle/editor-lock.client";
import {
  PENDING_ROTATION_UNVERIFIED_MESSAGE,
  readPendingRotation,
  writePendingRotation,
} from "@/application/lifecycle/pending-rotation.client";
import { VaultRuntime } from "@/application/vault-state.client";
import {
  activeStore,
  backup,
  closeAccountStore,
  closeLocalAccount,
  connectKeys,
  deleteLocalData,
  createLocalVault,
  generateRecoveryKey,
  history,
  initialize,
  lockVault,
  openAccountStore,
  openLocalAccount,
  openVault,
  restore,
  rotate,
  save,
  updatePage,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../../../../../packages/core/src/index";
import { rotateVaultWithNewAccessKey, setupVault } from "../../../../../packages/crypto/src/index";
import { keyBundleSchema, requireValue } from "../../../../../packages/shared/src/index";
import {
  accountStoreExists,
  deleteAllAccountStores,
  readAccountRegistry,
  registerAccount,
} from "../../../../../packages/storage/src/index";
import { VirtualPasskeyAuthenticator } from "../../../../../tests/fixtures/local-passkey";

function setupVirtualPasskey() {
  const authenticator = new VirtualPasskeyAuthenticator();
  passkey.registration.mockImplementation(
    (input: Parameters<typeof authenticator.registerInput>[0]) =>
      authenticator.registerInput(input),
  );
  passkey.authentication.mockImplementation(
    (input: Parameters<typeof authenticator.authenticateInput>[0]) =>
      authenticator.authenticateInput(input),
  );
  return () => {
    passkey.registration.mockReset();
    passkey.authentication.mockReset();
  };
}

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function holdExternalEditorLock() {
  const acquired = createDeferred();
  const release = createDeferred();
  const done = navigator.locks.request("veylo-editor", async () => {
    acquired.resolve();
    await release.promise;
  });
  return { acquired: acquired.promise, release: release.resolve, done };
}

async function isEditorLockAvailable() {
  let available = false;
  await navigator.locks.request("veylo-editor", { ifAvailable: true }, (lock) => {
    available = Boolean(lock);
  });
  return available;
}

async function createOpenedLocalVault() {
  const created = await setupVault(generateRecoveryKey());
  created.vakBytes.fill(0);
  const store = await openAccountStore(created.bundle.id);
  registerAccount(created.bundle.id, "local", true);
  useVault.reset({
    phase: "setup",
    accountId: created.bundle.id,
    hasLocalVault: true,
  });
  await store.meta.put({ key: "bundle", value: created.bundle });
  await openVault(created.recoveryKey);
  return created.recoveryKey;
}

afterEach(async () => {
  await lockVault(false, false);
  closeAccountStore();
  await deleteAllAccountStores();
  localStorage.clear();
  useVault.reset();
  vi.restoreAllMocks();
});

it("coalesces concurrent acquisitions in the same runtime without self-conflict", async () => {
  const runtime = new VaultRuntime();
  const manager = createEditorLockManager(runtime);

  try {
    const [first, second] = await Promise.all([manager.acquire(0), manager.acquire(0)]);
    expect(first?.acquired).toBe(true);
    expect(second?.acquired).toBe(false);
    expect(first?.owner).toBe(second?.owner);
    expect(await isEditorLockAvailable()).toBe(false);

    await manager.release(Symbol("other-owner"));
    expect(await isEditorLockAvailable()).toBe(false);

    await manager.release(first?.owner);
    expect(await isEditorLockAvailable()).toBe(true);
  } finally {
    await manager.release();
  }
});

it("serializes concurrent acquisitions while a previous lock is releasing", async () => {
  const runtime = new VaultRuntime();
  const manager = createEditorLockManager(runtime);

  try {
    const initialLease = await manager.acquire(0);
    expect(initialLease?.acquired).toBe(true);

    const releasing = manager.release();
    const [first, second] = await Promise.all([manager.acquire(0), manager.acquire(0)]);
    await releasing;

    expect(first?.owner).toBe(second?.owner);
    expect(Boolean(first?.acquired) !== Boolean(second?.acquired)).toBe(true);
    expect(await isEditorLockAvailable()).toBe(false);
  } finally {
    await manager.release();
  }
  expect(await isEditorLockAvailable()).toBe(true);
});

it("waits briefly for a releasing external holder and acquires once released", async () => {
  const runtime = new VaultRuntime();
  const manager = createEditorLockManager(runtime);

  const external = holdExternalEditorLock();
  await external.acquired;

  const acquiring = manager.acquire(0);
  setTimeout(() => external.release(), 40);

  try {
    const lease = await acquiring;
    await external.done;
    expect(lease?.acquired).toBe(true);
    expect(typeof lease?.owner).toBe("symbol");
    expect(await isEditorLockAvailable()).toBe(false);
  } finally {
    await manager.release();
  }
  expect(await isEditorLockAvailable()).toBe(true);
});

it("protects an active external holder, reports honest guidance, and succeeds on retry after release", async () => {
  const runtime = new VaultRuntime();
  const manager = createEditorLockManager(runtime);

  const external = holdExternalEditorLock();
  await external.acquired;

  try {
    await expect(manager.acquire(0)).rejects.toThrow(EDITOR_LOCK_HELD_MESSAGE);
    expect(await isEditorLockAvailable()).toBe(false);
  } finally {
    external.release();
    await external.done;
  }

  try {
    const lease = await manager.acquire(0);
    expect(lease?.acquired).toBe(true);
    expect(typeof lease?.owner).toBe("symbol");
  } finally {
    await manager.release();
  }
  expect(await isEditorLockAvailable()).toBe(true);
});

it("aborts an in-flight lock wait immediately when released or locked", async () => {
  const runtime = new VaultRuntime();
  const manager = createEditorLockManager(runtime);

  const external = holdExternalEditorLock();
  await external.acquired;

  try {
    const acquiring = manager.acquire(0);
    await expect.poll(() => runtime.editorLock.status).toBe("acquiring");
    runtime.lockGeneration++;
    await manager.release();
    await expect(acquiring).rejects.toThrow("保管庫はロックされています");
  } finally {
    external.release();
    await external.done;
  }

  expect(await isEditorLockAvailable()).toBe(true);
});

it("supports single-tab lock, close, reopen, concurrent unlock, and recovery after external lock release", async () => {
  const recovery = await createOpenedLocalVault();
  expect(await isEditorLockAvailable()).toBe(false);

  await closeLocalAccount();
  expect(useVault.getState().phase).toBe("setup");
  expect(await isEditorLockAvailable()).toBe(true);

  await openLocalAccount();
  expect(useVault.getState().phase).toBe("locked");

  await Promise.all([openVault(recovery), openVault(recovery)]);
  expect(useVault.getState().phase).toBe("open");
  expect(await isEditorLockAvailable()).toBe(false);

  await lockVault();
  expect(useVault.getState().phase).toBe("locked");
  expect(await isEditorLockAvailable()).toBe(true);

  const external = holdExternalEditorLock();
  await external.acquired;
  try {
    await expect(openVault(recovery)).rejects.toThrow(EDITOR_LOCK_HELD_MESSAGE);
    expect(useVault.getState().phase).toBe("locked");
  } finally {
    external.release();
    await external.done;
  }

  await openVault(recovery);
  expect(useVault.getState().phase).toBe("open");
  expect(await isEditorLockAvailable()).toBe(false);
});

it("keeps the editor lock held across delayed write draining and prevents a re-unlock or external holder from racing with lock teardown", async () => {
  const recovery = await createOpenedLocalVault();
  const item = createItem();
  await save(item);

  const store = requireValue(activeStore());
  const originalSave = store.save.bind(store);
  const writeGate = createDeferred();
  const writeStarted = createDeferred();
  vi.spyOn(store, "save").mockImplementationOnce(async (encrypted) => {
    writeStarted.resolve();
    await writeGate.promise;
    await originalSave(encrypted);
  });

  const writing = updatePage(item.id, { title: "persisted during drain" });
  await writeStarted.promise;

  // Start locking while the write is blocked, then concurrently attempt to reopen and probe externally.
  const locking = lockVault(false, false);
  const reopening = openVault(recovery);
  await Promise.resolve();
  expect(await isEditorLockAvailable()).toBe(false);

  writeGate.resolve();
  await Promise.all([writing, locking, reopening]);

  expect(useVault.getState().phase).toBe("open");
  expect(await isEditorLockAvailable()).toBe(false);
  expect(useVault.getState().items.find((entry) => entry.id === item.id)?.title).toBe(
    "persisted during drain",
  );
});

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

it("locks and starts releasing veylo-editor synchronously via browser lifecycle pagehide and BFCache pageshow handlers", async () => {
  const recovery = await createOpenedLocalVault();
  const addListenerSpy = vi.spyOn(window, "addEventListener");
  const unsubscribe = subscribeBrowserLifecycle();
  try {
    const pagehideListener = addListenerSpy.mock.calls.find(([name]) => name === "pagehide")?.[1];
    const pageshowListener = addListenerSpy.mock.calls.find(([name]) => name === "pageshow")?.[1];
    expect(pagehideListener).toBeTypeOf("function");
    expect(pageshowListener).toBeTypeOf("function");
    assert(typeof pagehideListener === "function");
    assert(typeof pageshowListener === "function");

    pagehideListener(new PageTransitionEvent("pagehide", { persisted: true }));
    expect(useVault.getState().phase).toBe("locked");
    await expect.poll(() => isEditorLockAvailable()).toBe(true);

    await openVault(recovery);
    expect(await isEditorLockAvailable()).toBe(false);

    pageshowListener(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(useVault.getState().phase).toBe("locked");
    await expect.poll(() => isEditorLockAvailable()).toBe(true);
  } finally {
    unsubscribe();
  }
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

it("rejects deleteLocalData when an external holder owns veylo-editor and keeps DB, outbox, and registry intact", async () => {
  const recovery = await createOpenedLocalVault();
  const accountId = requireValue(useVault.getState().accountId);
  const item = createItem();
  item.title = "must survive rejected delete";
  await save(item);
  const queueCount = await requireValue(activeStore()).queue.count();
  await lockVault();

  const approvedSession = {
    userId: accountId,
    deviceId: crypto.randomUUID(),
    approved: true,
    expiresAt: Date.now() + 60_000,
  };
  useVault.setState({ session: approvedSession });

  const external = holdExternalEditorLock();
  await external.acquired;
  try {
    await expect(deleteLocalData()).rejects.toThrow(EDITOR_LOCK_HELD_MESSAGE);
    expect(useVault.getState().session).toEqual(approvedSession);
    expect(await accountStoreExists(accountId)).toBe(true);
    expect(readAccountRegistry().accounts.some((entry) => entry.id === accountId)).toBe(true);
    expect(await isEditorLockAvailable()).toBe(false);
  } finally {
    external.release();
    await external.done;
  }

  expect(await requireValue(activeStore()).queue.count()).toBe(queueCount);
  await openVault(recovery);
  expect(useVault.getState().items.find((entry) => entry.id === item.id)?.title).toBe(
    "must survive rejected delete",
  );
});

it("holds veylo-editor and transitions out of open across the entire deleteLocalData DB deletion window", async () => {
  const recovery = await createOpenedLocalVault();
  const accountId = requireValue(useVault.getState().accountId);
  const item = createItem();
  await save(item);

  // Intercept indexedDB.deleteDatabase to pause right during DB deletion.
  const { started: deleteStarted, gate: deleteGate } = spyPauseDeleteDatabaseOnce();

  const deleting = deleteLocalData();
  await deleteStarted.promise;

  // During DB deletion: phase must not be open and veylo-editor must stay held against external contexts.
  expect(useVault.getState().phase).not.toBe("open");
  expect(await isEditorLockAvailable()).toBe(false);

  deleteGate.resolve();
  await deleting;

  expect(useVault.getState().phase).toBe("setup");
  expect(await isEditorLockAvailable()).toBe(true);
  expect(await accountStoreExists(accountId)).toBe(false);
  expect(readAccountRegistry().accounts.some((entry) => entry.id === accountId)).toBe(false);
  expect(recovery).toBeTruthy();
});

it("rejects rotate when an external holder owns veylo-editor and leaves stored bundle and items unchanged", async () => {
  const recovery = await createOpenedLocalVault();
  const item = createItem();
  item.title = "untouched by rejected rotate";
  await save(item);
  const store = requireValue(activeStore());
  const bundleBefore = JSON.stringify(await store.bundle());
  const vaultId = requireValue(useVault.getState().bundle).vaults[0].id;
  await lockVault();

  const external = holdExternalEditorLock();
  await external.acquired;
  try {
    await expect(rotate(vaultId, generateRecoveryKey())).rejects.toThrow(EDITOR_LOCK_HELD_MESSAGE);
    expect(JSON.stringify(await store.bundle())).toBe(bundleBefore);
    expect(await isEditorLockAvailable()).toBe(false);
  } finally {
    external.release();
    await external.done;
  }

  await openVault(recovery);
  expect(useVault.getState().items.find((entry) => entry.id === item.id)?.title).toBe(
    "untouched by rejected rotate",
  );
});

it("rejects rotate from a stale locked snapshot after another tab rotated keys and preserves V2 data and history", async () => {
  const resetPasskey = setupVirtualPasskey();
  try {
    const recoveryV1 = generateRecoveryKey();
    await createLocalVault(recoveryV1);
    const item = createItem();
    item.title = "v1 item before external rotation";
    await save(item);
    const store = requireValue(activeStore());
    const staleBundleV1 = requireValue(useVault.getState().bundle);
    const vaultId = staleBundleV1.vaults[0].id;
    await lockVault();

    // Simulate another tab rotating V1 -> V2 in IndexedDB and then releasing veylo-editor.
    const rotated = await rotateVaultWithNewAccessKey(staleBundleV1, vaultId, recoveryV1);
    rotated.vakBytes.fill(0);
    await store.meta.put({ key: "bundle", value: rotated.bundle });
    const bundleV2Json = JSON.stringify(rotated.bundle);

    // Current tab still holds the stale V1 bundle in useVault state; rotate must be rejected before overwriting V2.
    useVault.setState({ bundle: staleBundleV1, phase: "locked" });
    await expect(rotate(vaultId, recoveryV1)).rejects.toThrow("別のタブで鍵が更新されました");
    expect(JSON.stringify(await store.bundle())).toBe(bundleV2Json);
    expect(await isEditorLockAvailable()).toBe(true);

    // Existing V2 bundle, item, outbox, and V1 history must remain decryptable.
    await openVault(recoveryV1);
    expect(useVault.getState().items.find((entry) => entry.id === item.id)?.title).toBe(
      "v1 item before external rotation",
    );
    expect((await history(item.id)).items.length).toBeGreaterThan(0);
  } finally {
    resetPasskey();
  }
});

it("succeeds when rotating a locked local vault with a fresh matching bundle and holds veylo-editor", async () => {
  const resetPasskey = setupVirtualPasskey();
  try {
    const recoveryV1 = generateRecoveryKey();
    await createLocalVault(recoveryV1);
    const item = createItem();
    item.title = "locked rotate item";
    await save(item);
    const vaultId = requireValue(useVault.getState().bundle).vaults[0].id;
    await lockVault();
    expect(await isEditorLockAvailable()).toBe(true);

    await rotate(vaultId, recoveryV1);

    expect(useVault.getState().phase).toBe("open");
    expect(requireValue(useVault.getState().bundle).vaults[0].keyVersion).toBe(2);
    expect(await isEditorLockAvailable()).toBe(false);
    expect(useVault.getState().items.find((entry) => entry.id === item.id)?.title).toBe(
      "locked rotate item",
    );
    expect((await history(item.id)).items.length).toBeGreaterThan(0);
  } finally {
    resetPasskey();
  }
});

it("releases deleteLocalData lock atomically inside the transition so a queued restore retains its own lock", async () => {
  const recovery = await createOpenedLocalVault();
  const item = createItem();
  item.title = "restored right after delete";
  await save(item);
  const { text: exported } = await backup(recovery);

  const { started: deleteStarted, gate: deleteGate } = spyPauseDeleteDatabaseOnce();

  const deleting = deleteLocalData();
  await deleteStarted.promise;

  // Queue restore at the same epoch while deleteLocalData is still deleting; external acquisition must stay blocked.
  let restoreDone = false;
  const queuedRestore = restore(exported, recovery).then(() => (restoreDone = true));
  await Promise.resolve();
  expect(restoreDone).toBe(false);
  expect(await isEditorLockAvailable()).toBe(false);

  deleteGate.resolve();
  await Promise.all([deleting, queuedRestore]);

  // After both settle, restore must remain open AND still hold its own veylo-editor lock.
  expect(useVault.getState().phase).toBe("open");
  expect(await isEditorLockAvailable()).toBe(false);
  expect(useVault.getState().items.find((entry) => entry.id === item.id)?.title).toBe(
    "restored right after delete",
  );
});

it("rejects openVault when another context rotates keys in IndexedDB while decryption is in flight", async () => {
  const recovery = await createOpenedLocalVault();
  const item = createItem();
  item.title = "protected against stale unlock";
  await save(item);
  const store = requireValue(activeStore());
  const bundleV1 = requireValue(useVault.getState().bundle);
  const vaultId = bundleV1.vaults[0].id;
  await lockVault();

  // Pause inside crypto.subtle.deriveBits/decrypt during openVault's unlock() while another context rotates V1 -> V2.
  const decryptStarted = createDeferred();
  const decryptGate = createDeferred();
  const originalDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "decrypt").mockImplementationOnce(async (...args) => {
    decryptStarted.resolve();
    await decryptGate.promise;
    return originalDecrypt(...args);
  });

  const staleUnlock = openVault(recovery).then(
    () => undefined,
    (error: unknown) => error,
  );
  await decryptStarted.promise;

  // Another context rotates V1 -> V2 in IndexedDB and releases veylo-editor before staleUnlock reaches acquireEditor.
  const rotated = await rotateVaultWithNewAccessKey(bundleV1, vaultId, recovery);
  rotated.vakBytes.fill(0);
  await store.meta.put({ key: "bundle", value: rotated.bundle });

  decryptGate.resolve();
  const error = await staleUnlock;
  expect(error).toBeInstanceOf(Error);
  assert(error instanceof Error);
  expect(error.message).toContain("別のタブで鍵が更新されました");
  expect(useVault.getState().phase).toBe("locked");
  expect(await isEditorLockAvailable()).toBe(true);
  expect(useVault.getState().bundle?.vaults[0].keyVersion).toBe(2);

  // Retrying openVault now uses the latest V2 bundle and opens cleanly.
  await openVault(recovery);
  expect(useVault.getState().phase).toBe("open");
  expect(useVault.getState().bundle?.vaults[0].keyVersion).toBe(2);
  expect(useVault.getState().items.find((entry) => entry.id === item.id)?.title).toBe(
    "protected against stale unlock",
  );
});

it("does not overwrite a newly switched account's bundle when a stale unlock freshness read completes late", async () => {
  const recoveryA = await createOpenedLocalVault();
  const accountAId = requireValue(useVault.getState().accountId);
  const storeA = requireValue(activeStore());
  const bundleAV1 = requireValue(useVault.getState().bundle);
  const vaultAId = bundleAV1.vaults[0].id;
  await lockVault();

  // Rotate A to V2 on disk while delaying storeA.bundle() inside performActivation's freshness check.
  const rotatedA = await rotateVaultWithNewAccessKey(bundleAV1, vaultAId, recoveryA);
  rotatedA.vakBytes.fill(0);

  const { started: freshnessStarted, gate: freshnessGate } = spyDelayedSecondBundle(
    storeA,
    bundleAV1,
    rotatedA.bundle,
  );

  const staleUnlockA = openVault(recoveryA).then(
    () => undefined,
    (error: unknown) => error,
  );
  await freshnessStarted.promise;

  // Switch to Account B while Account A's stale freshness read is still suspended.
  await lockVault(false, false);
  await closeLocalAccount();
  const recoveryB = await createOpenedLocalVault();
  const accountBId = requireValue(useVault.getState().accountId);
  const bundleBJson = JSON.stringify(useVault.getState().bundle);
  expect(accountBId).not.toBe(accountAId);

  // Resume Account A's delayed freshness read; Account B's bundle/keys/phase/lock must remain untouched.
  freshnessGate.resolve();
  expect(await staleUnlockA).toBeInstanceOf(Error);
  expect(useVault.getState().phase).toBe("open");
  expect(useVault.getState().accountId).toBe(accountBId);
  expect(JSON.stringify(useVault.getState().bundle)).toBe(bundleBJson);
  expect(await isEditorLockAvailable()).toBe(false);
  expect(recoveryB).toBeTruthy();
});

it("does not block deleteLocalData behind a canceled openLocalPages read when retaining veylo-editor", async () => {
  const recovery = await createOpenedLocalVault();
  const accountId = requireValue(useVault.getState().accountId);
  await lockVault();

  const store = requireValue(activeStore());
  const readStarted = createDeferred();
  const readGate = createDeferred();
  const originalItemsByVault = store.itemsByVault.bind(store);
  vi.spyOn(store, "itemsByVault").mockImplementationOnce((vaultId) =>
    originalItemsByVault(vaultId).then(async (rows) => {
      readStarted.resolve();
      await readGate.promise;
      return rows;
    }),
  );

  const interruptedOpen = openVault(recovery).then(
    () => undefined,
    (error: unknown) => error,
  );
  await readStarted.promise;

  // deleteLocalData must complete without waiting on the canceled readGate.
  try {
    await deleteLocalData();
    expect(useVault.getState().phase).toBe("setup");
    expect(await accountStoreExists(accountId)).toBe(false);
    expect(await isEditorLockAvailable()).toBe(true);
  } finally {
    readGate.resolve();
    expect(await interruptedOpen).toBeInstanceOf(Error);
  }
});

it("does not overwrite a newly switched account's state when a delayed rotate bundle check resumes late", async () => {
  const resetPasskey = setupVirtualPasskey();
  try {
    const recoveryA = generateRecoveryKey();
    await createLocalVault(recoveryA);
    const storeA = requireValue(activeStore());
    const bundleA = requireValue(useVault.getState().bundle);
    const vaultAId = bundleA.vaults[0].id;
    await lockVault();

    const bundleCheckStarted = createDeferred();
    const bundleCheckGate = createDeferred();
    vi.spyOn(storeA, "bundle").mockImplementationOnce(async () => {
      bundleCheckStarted.resolve();
      await bundleCheckGate.promise;
      return bundleA;
    });

    const staleRotate = rotate(vaultAId, recoveryA).then(
      () => undefined,
      (error: unknown) => error,
    );
    await bundleCheckStarted.promise;

    // Switch to Account B while Account A's rotate bundle check is still paused.
    await lockVault(false, false);
    await closeLocalAccount();
    const recoveryB = await createOpenedLocalVault();
    const accountBId = requireValue(useVault.getState().accountId);
    const bundleBJson = JSON.stringify(useVault.getState().bundle);

    bundleCheckGate.resolve();
    expect(await staleRotate).toBeInstanceOf(Error);
    expect(useVault.getState().phase).toBe("open");
    expect(useVault.getState().accountId).toBe(accountBId);
    expect(JSON.stringify(useVault.getState().bundle)).toBe(bundleBJson);
    expect(await isEditorLockAvailable()).toBe(false);
    expect(recoveryB).toBeTruthy();
  } finally {
    resetPasskey();
  }
});

it("does not overwrite a newly switched account's state when a rejected restore's resetFailedRestore bundle read finishes late", async () => {
  const recoveryA = await createOpenedLocalVault();
  const itemA = createItem();
  itemA.title = "account A backup item";
  await save(itemA);
  const { text: exportedA } = await backup(recoveryA);
  const storeA = requireValue(activeStore());
  const bundleA = requireValue(useVault.getState().bundle);
  await lockVault();

  // Rejected restore before lock acquisition must not perform post-failure DB reads or mutate state.
  let calls = 0;
  vi.spyOn(storeA, "bundle").mockImplementation(async () => {
    calls++;
    return bundleA;
  });

  const external = holdExternalEditorLock();
  await external.acquired;
  try {
    await expect(restore(exportedA, recoveryA)).rejects.toThrow(EDITOR_LOCK_HELD_MESSAGE);
    expect(calls).toBe(1);
  } finally {
    external.release();
    await external.done;
  }

  await lockVault(false, false);
  await closeLocalAccount();
  const recoveryB = await createOpenedLocalVault();
  const accountBId = requireValue(useVault.getState().accountId);
  const bundleBJson = JSON.stringify(useVault.getState().bundle);

  expect(useVault.getState().phase).toBe("open");
  expect(useVault.getState().accountId).toBe(accountBId);
  expect(JSON.stringify(useVault.getState().bundle)).toBe(bundleBJson);
  expect(await isEditorLockAvailable()).toBe(false);
  expect(recoveryB).toBeTruthy();
});

it("allows lockVault to immediately clear keys and release veylo-editor when restore pauses in post-commit refresh, keeping DB and outbox intact", async () => {
  const recovery = await createOpenedLocalVault();
  const accountId = requireValue(useVault.getState().accountId);
  const item = createItem();
  item.title = "committed before delayed refresh";
  await save(item);
  const { text: exported } = await backup(recovery);
  const store = requireValue(activeStore());
  await lockVault();

  // Pause inside Phase 3 refresh (itemsByVault) AFTER Phase 2 restoreMissing committed durably.
  const refreshStarted = createDeferred();
  const refreshGate = createDeferred();
  const originalItemsByVault = store.itemsByVault.bind(store);
  vi.spyOn(store, "itemsByVault").mockImplementationOnce((vaultId) =>
    originalItemsByVault(vaultId).then(async (rows) => {
      refreshStarted.resolve();
      await refreshGate.promise;
      return rows;
    }),
  );

  const restoring = restore(exported, recovery).then(
    () => undefined,
    (error: unknown) => error,
  );
  await refreshStarted.promise;

  // lockVault must NOT hang on post-commit refresh: it clears keys and releases veylo-editor immediately.
  await lockVault(false, false);
  expect(useVault.getState().phase).toBe("locked");
  expect(await isEditorLockAvailable()).toBe(true);
  expect(await accountStoreExists(accountId)).toBe(true);
  expect(await store.queue.count()).toBeGreaterThan(0);

  // Another context (or subsequent unlock) can immediately acquire veylo-editor and read the restored data.
  await openVault(recovery);
  expect(useVault.getState().phase).toBe("open");
  expect(useVault.getState().items.find((entry) => entry.id === item.id)?.title).toBe(
    "committed before delayed refresh",
  );

  refreshGate.resolve();
  expect(await restoring).toBeInstanceOf(Error);
  expect(useVault.getState().phase).toBe("open");
  expect(await isEditorLockAvailable()).toBe(false);
});

it("aborts an in-flight POST /api/keys during rotate when lockVault runs and keeps a subsequent unlock intact", async () => {
  const resetPasskey = setupVirtualPasskey();
  try {
    const recovery = generateRecoveryKey();
    await createLocalVault(recovery);
    const store = requireValue(activeStore());
    const bundle = requireValue(useVault.getState().bundle);
    const vaultId = bundle.vaults[0].id;
    const item = createItem();
    item.title = "safe across aborted cloud rotate";
    await save(item);

    // Configure cloud session + device identity so rotate takes the synced uploadSyncedRotation path.
    const { commitDeviceIdentity } = await import("@/application/devices/device-identity.client");
    const { generateDeviceKeyPair } = await import("@veylo/crypto");
    const devicePair = await generateDeviceKeyPair(crypto.randomUUID());
    await commitDeviceIdentity(store, devicePair);
    await store.meta.put({ key: "userId", value: bundle.id });
    await store.meta.put({ key: "keyVersion", value: 1 });
    useVault.setState({
      accountKind: "cloud",
      session: {
        userId: bundle.id,
        deviceId: devicePair.deviceId,
        approved: true,
      },
    });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);

    const uploadStarted = createDeferred();
    let capturedSignal: AbortSignal | undefined;
    const originalFetch = globalThis.fetch;
    const routes = new Map<string, () => Response>([
      [
        "/api/me",
        () =>
          Response.json({
            userId: bundle.id,
            deviceId: devicePair.deviceId,
            approved: true,
            deviceKeyEnrolled: true,
            hasGrant: true,
            hasRecoveryKey: true,
          }),
      ],
      [
        "/api/auth/reauth/options",
        () => Response.json({ challenge: "test-challenge", deviceId: devicePair.deviceId }),
      ],
      ["/api/auth/reauth/verify", () => Response.json({ ok: true })],
      [
        "/api/devices",
        () =>
          Response.json([
            {
              id: devicePair.deviceId,
              name: "This Device",
              status: "approved",
              signPublicKey: devicePair.signPublicKey,
              encryptPublicKey: devicePair.encryptPublicKey,
              keyFingerprint: devicePair.fingerprint,
              createdAt: Date.now(),
              lastSeenAt: Date.now(),
            },
          ]),
      ],
      ["/api/keys", () => Response.json({ bundle, version: 1 })],
      ["/api/keys/fence", () => Response.json({ bundle, version: 2 })],
    ]);
    stubAbortingKeysPostFetch(routes, originalFetch, uploadStarted, (sig) => {
      capturedSignal = sig;
    });

    const confirmation = {
      userId: bundle.id,
      deviceId: devicePair.deviceId,
      recipients: [{ id: devicePair.deviceId, keyFingerprint: devicePair.fingerprint }],
    };
    const rotating = rotate(vaultId, recovery, confirmation).then(
      () => undefined,
      (error: unknown) => error,
    );
    await uploadStarted.promise;

    // lockVault must abort POST /api/keys via AbortSignal without hanging, and release veylo-editor.
    await lockVault(false, false);
    expect(capturedSignal?.aborted).toBe(true);
    expect(await rotating).toBeInstanceOf(Error);
    expect(await isEditorLockAvailable()).toBe(true);

    // Re-opening after the aborted rotation keeps the vault intact at keyVersion 1.
    await openVault(recovery);
    expect(useVault.getState().phase).toBe("open");
    expect(requireValue(useVault.getState().bundle).vaults[0].keyVersion).toBe(1);
    expect(useVault.getState().items.find((entry) => entry.id === item.id)?.title).toBe(
      "safe across aborted cloud rotate",
    );
  } finally {
    vi.unstubAllGlobals();
    resetPasskey();
  }
});

function requestPath(input: RequestInfo | URL): string {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return new URL(raw, window.location.origin).pathname;
}

function parseBody<T>(body: BodyInit | null | undefined, schema: v.GenericSchema<unknown, T>): T {
  return v.parse(schema, JSON.parse(typeof body === "string" ? body : "{}"));
}

async function setupCloudRotateFixture() {
  const recovery = generateRecoveryKey();
  await createLocalVault(recovery);
  const store = requireValue(activeStore());
  const bundle = requireValue(useVault.getState().bundle);
  const vaultId = bundle.vaults[0].id;
  const item = createItem();
  item.title = "reconciled across uncertain rotation";
  await save(item);

  const { commitDeviceIdentity } = await import("@/application/devices/device-identity.client");
  const { generateDeviceKeyPair } = await import("@veylo/crypto");
  const devicePair = await generateDeviceKeyPair(crypto.randomUUID());
  await commitDeviceIdentity(store, devicePair);
  await store.meta.put({ key: "userId", value: bundle.id });
  await store.meta.put({ key: "keyVersion", value: 1 });
  useVault.setState({
    accountKind: "cloud",
    session: {
      userId: bundle.id,
      deviceId: devicePair.deviceId,
      approved: true,
    },
  });
  const confirmation = {
    userId: bundle.id,
    deviceId: devicePair.deviceId,
    recipients: [{ id: devicePair.deviceId, keyFingerprint: devicePair.fingerprint }],
  };
  const routes = new Map<string, () => Response>([
    [
      "/api/me",
      () =>
        Response.json({
          userId: bundle.id,
          deviceId: devicePair.deviceId,
          approved: true,
          deviceKeyEnrolled: true,
          hasGrant: true,
          hasRecoveryKey: true,
        }),
    ],
    [
      "/api/auth/reauth/options",
      () => Response.json({ challenge: "test-challenge", deviceId: devicePair.deviceId }),
    ],
    ["/api/auth/reauth/verify", () => Response.json({ ok: true })],
    [
      "/api/devices",
      () =>
        Response.json([
          {
            id: devicePair.deviceId,
            name: "This Device",
            status: "approved",
            signPublicKey: devicePair.signPublicKey,
            encryptPublicKey: devicePair.encryptPublicKey,
            keyFingerprint: devicePair.fingerprint,
            createdAt: Date.now(),
            lastSeenAt: Date.now(),
          },
        ]),
    ],
  ]);
  return { recovery, store, bundle, vaultId, item, confirmation, routes };
}

it("reconciles to server V2 before editing when server commits POST /api/keys right before lockVault aborts fetch", async () => {
  const resetPasskey = setupVirtualPasskey();
  try {
    const { recovery, store, bundle, vaultId, item, confirmation, routes } =
      await setupCloudRotateFixture();
    let online = true;
    vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);

    const uploadCommitted = createDeferred();
    stubCommitThenAbortKeysFetch(bundle, routes, uploadCommitted);

    const rotating = rotate(vaultId, recovery, confirmation).then(
      () => undefined,
      (error: unknown) => error,
    );
    await uploadCommitted.promise;

    await lockVault();
    expect(await rotating).toBeInstanceOf(Error);
    expect(await isEditorLockAvailable()).toBe(true);
    expect(await readPendingRotation(store)).toMatchObject({
      baseVersion: 1,
      vaultId,
      nextKeyVersion: 2,
    });

    // Offline unlock must refuse stale V1 editing while rotation outcome is unverified.
    online = false;
    await expect(openVault(recovery)).rejects.toThrow(PENDING_ROTATION_UNVERIFIED_MESSAGE);
    expect(useVault.getState().phase).toBe("locked");
    expect(await isEditorLockAvailable()).toBe(true);

    // Online unlock reconciles via GET /api/keys and converges directly to V2 before editing.
    online = true;
    await openVault(recovery);
    expect(useVault.getState().phase).toBe("open");
    expect(useVault.getState().bundle?.vaults[0].keyVersion).toBe(2);
    expect((await store.meta.get("keyVersion"))?.value).toBe(2);
    expect(await readPendingRotation(store)).toBeUndefined();
    expect(useVault.getState().items.find((entry) => entry.id === item.id)?.title).toBe(
      "reconciled across uncertain rotation",
    );
  } finally {
    vi.unstubAllGlobals();
    resetPasskey();
  }
});

it("persists pendingRotation across response loss, offline mode, and restart, then converges to V2 when back online", async () => {
  const resetPasskey = setupVirtualPasskey();
  try {
    const { recovery, store, bundle, vaultId, item, confirmation, routes } =
      await setupCloudRotateFixture();
    const nextRecoveryKey = generateRecoveryKey();
    let online = true;
    vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);

    stubCommitThenDropKeysFetch(bundle, routes);

    await expect(
      rotate(vaultId, { recoveryKey: recovery, nextRecoveryKey }, confirmation),
    ).rejects.toThrow("Failed to fetch");
    expect(await isEditorLockAvailable()).toBe(true);
    expect(await readPendingRotation(store)).toMatchObject({ baseVersion: 1, nextKeyVersion: 2 });

    // Simulate full browser restart while offline.
    online = false;
    closeAccountStore();
    useVault.reset();
    await initialize();
    expect(useVault.getState().phase).toBe("locked");
    await expect(openVault(recovery)).rejects.toThrow(PENDING_ROTATION_UNVERIFIED_MESSAGE);
    expect(useVault.getState().phase).toBe("locked");

    // Return online and unlock: reconciles via GET /api/keys and opens directly in V2.
    online = true;
    await expect(openVault(recovery)).rejects.toThrow();
    await openVault(nextRecoveryKey);
    const reopenedStore = requireValue(activeStore());
    expect(useVault.getState().phase).toBe("open");
    expect(useVault.getState().bundle?.vaults[0].keyVersion).toBe(2);
    expect((await reopenedStore.meta.get("keyVersion"))?.value).toBe(2);
    expect(await readPendingRotation(reopenedStore)).toBeUndefined();
    expect(useVault.getState().items.find((entry) => entry.id === item.id)?.title).toBe(
      "reconciled across uncertain rotation",
    );
  } finally {
    vi.unstubAllGlobals();
    resetPasskey();
  }
});

it("does not clear pendingRotation on non-terminal GET /api/keys V1 while POST is still in flight, then converges to V2 via fence", async () => {
  const resetPasskey = setupVirtualPasskey();
  try {
    const { recovery, store, bundle, vaultId, confirmation, routes } =
      await setupCloudRotateFixture();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);

    const postDispatched = createDeferred();
    const { runPendingCommit } = stubFenceRaceKeysFetch(bundle, routes, postDispatched);
    const pendingServerCommit = runPendingCommit;

    const rotating = rotate(vaultId, recovery, confirmation).then(
      () => undefined,
      (error: unknown) => error,
    );
    await postDispatched.promise;
    await lockVault();
    expect(await rotating).toBeInstanceOf(Error);

    // Normal sync GET /api/keys returns V1 (version === baseVersion === 1) while POST is still in flight.
    // This is NOT terminal and MUST NOT clear pendingRotation.
    await connectKeys();
    expect(await readPendingRotation(store)).toMatchObject({ baseVersion: 1, nextKeyVersion: 2 });

    // Now the in-flight POST commits V2 on the server AFTER the stale GET V1.
    pendingServerCommit();

    // Next unlock fences via POST /api/keys/fence and converges directly to V2 before any edit.
    await openVault(recovery);
    expect(useVault.getState().phase).toBe("open");
    expect(useVault.getState().bundle?.vaults[0].keyVersion).toBe(2);
    expect((await store.meta.get("keyVersion"))?.value).toBe(2);
    expect(await readPendingRotation(store)).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
    resetPasskey();
  }
});

it("blocks offline restore and blocks concurrent unlock when another context leaves pendingRotation during decryption", async () => {
  const recovery = await createOpenedLocalVault();
  const store = requireValue(activeStore());
  const bundle = requireValue(useVault.getState().bundle);
  const vaultId = bundle.vaults[0].id;
  const item = createItem();
  item.title = "v1 item before uncertain rotation";
  await save(item);
  const { text: exported } = await backup(recovery);
  await lockVault();

  // 1. Offline restore into an account with pendingRotation MUST be rejected after acquiring veylo-editor.
  await writePendingRotation(store, {
    operationId: "op-offline-restore",
    baseVersion: 1,
    vaultId,
    nextKeyVersion: 2,
    nextAccessKeyVersion: 2,
  });
  await expect(restore(exported, recovery)).rejects.toThrow(PENDING_ROTATION_UNVERIFIED_MESSAGE);
  expect(useVault.getState().phase).toBe("locked");
  expect(await isEditorLockAvailable()).toBe(true);
  expect((await readPendingRotation(store))?.operationId).toBe("op-offline-restore");

  // Clear marker, then test concurrent openVault where another context writes pendingRotation during decryption.
  await store.meta.delete("pendingRotation");
  const decryptStarted = createDeferred();
  const decryptGate = createDeferred();
  const originalDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "decrypt").mockImplementationOnce(async (...args) => {
    decryptStarted.resolve();
    await decryptGate.promise;
    return originalDecrypt(...args);
  });

  const opening = openVault(recovery).then(
    () => undefined,
    (error: unknown) => error,
  );
  await decryptStarted.promise;

  // Another context dispatches & aborts a rotation while openVault is decrypting, leaving pendingRotation.
  await writePendingRotation(store, {
    operationId: "op-during-decrypt",
    baseVersion: 1,
    vaultId,
    nextKeyVersion: 2,
    nextAccessKeyVersion: 2,
  });
  decryptGate.resolve();

  const openError = await opening;
  assert(openError instanceof Error);
  expect(openError.message).toContain(PENDING_ROTATION_UNVERIFIED_MESSAGE);
  expect(useVault.getState().phase).toBe("locked");
  expect(await isEditorLockAvailable()).toBe(true);
  expect((await readPendingRotation(store))?.operationId).toBe("op-during-decrypt");
});

it("prevents a delayed 4xx from a canceled rotate from deleting a newer operation's pendingRotation marker", async () => {
  const resetPasskey = setupVirtualPasskey();
  try {
    const { recovery, store, bundle, vaultId, confirmation, routes } =
      await setupCloudRotateFixture();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);

    const postDispatched = createDeferred();
    const delayedReject = createDeferred();
    stubDelayed403KeysPostFetch(routes, postDispatched, delayedReject);

    const oldRotate = rotate(vaultId, recovery, confirmation).then(
      () => undefined,
      (error: unknown) => error,
    );
    await postDispatched.promise;
    const oldMarker = requireValue(await readPendingRotation(store));

    // Cancel old rotate via lockVault, then a newer rotation writes a distinct operationId marker.
    await lockVault();
    await writePendingRotation(store, {
      operationId: "newer-operation-id",
      baseVersion: 2,
      vaultId,
      nextKeyVersion: 3,
      nextAccessKeyVersion: 3,
    });
    expect(oldMarker.operationId).not.toBe("newer-operation-id");

    // Now the old canceled POST /api/keys receives a delayed 403 response.
    delayedReject.resolve();
    expect(await oldRotate).toBeInstanceOf(Error);

    // The newer operation's marker MUST remain intact.
    expect(await readPendingRotation(store)).toMatchObject({
      operationId: "newer-operation-id",
      baseVersion: 2,
    });
    expect(bundle.vaults[0].keyVersion).toBe(1);
  } finally {
    vi.unstubAllGlobals();
    resetPasskey();
  }
});

function parseBaseVersion(body: BodyInit | null | undefined) {
  if (typeof body !== "string") return -1;
  const match = /"baseVersion":(\d+)/.exec(body);
  return match ? Number(match[1]) : -1;
}

it("does not dispatch POST /api/keys/fence when another context holds veylo-editor during an in-flight rotation", async () => {
  const recovery = await createOpenedLocalVault();
  const store = requireValue(activeStore());
  const bundle = requireValue(await store.bundle());
  const vaultId = bundle.vaults[0].id;
  await lockVault();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);

  const fenceServer = stubVersionedFenceFetch(bundle);

  // Context A legitimately holds veylo-editor, persists pendingRotation, and has POST /api/keys in flight.
  const external = holdExternalEditorLock();
  await external.acquired;
  try {
    await writePendingRotation(store, {
      operationId: "context-a-active-rotate",
      baseVersion: 1,
      vaultId,
      nextKeyVersion: 2,
      nextAccessKeyVersion: 2,
    });

    // Context B tries to unlock while Context A holds the lock -> must fail with EDITOR_LOCK_HELD_MESSAGE without fencing.
    await expect(openVault(recovery)).rejects.toThrow(EDITOR_LOCK_HELD_MESSAGE);
    expect(fenceServer.getFenceCalls()).toBe(0);

    // Context A's in-flight POST /api/keys succeeds cleanly with baseVersion=1 (no KEY_CONFLICT).
    const response = await fetch("/api/keys", {
      method: "POST",
      body: JSON.stringify({ baseVersion: 1, bundle }),
    });
    expect(response.status).toBe(200);
    expect(fenceServer.getServerVersion()).toBe(2);
  } finally {
    vi.unstubAllGlobals();
    external.release();
    await external.done;
  }
});

it("preserves pendingKeys V2 when a delayed GET /api/keys V1 completes after fence V2, and rejects same-version substitution", async () => {
  const recovery = await createOpenedLocalVault();
  const store = requireValue(activeStore());
  const v1Bundle = requireValue(useVault.getState().bundle);
  const vaultId = v1Bundle.vaults[0].id;
  const item = createItem();
  item.title = "safe across delayed GET V1";
  await save(item);
  await lockVault();

  const { bundle: v2Bundle } = await rotateVaultWithNewAccessKey(v1Bundle, vaultId, recovery);
  await store.meta.put({ key: "userId", value: v1Bundle.id });
  await store.meta.put({ key: "keyVersion", value: 1 });
  await writePendingRotation(store, {
    operationId: "op-delayed-get",
    baseVersion: 1,
    vaultId,
    nextKeyVersion: 2,
    nextAccessKeyVersion: 2,
  });

  const delayedGetStarted = createDeferred();
  const delayedGetGate = createDeferred();
  stubDelayedKeysGetFetch(v1Bundle, delayedGetStarted, delayedGetGate);

  try {
    // 1. Start a normal GET /api/keys that will return stale V1 (version 1) late.
    const delayedGet = connectKeys();
    await delayedGetStarted.promise;

    // 2. Fence returns V2 (version 2), persists pendingKeys=V2, and clears pendingRotation.
    await connectKeys({ bundle: v2Bundle, version: 2 });
    expect((await store.meta.get("pendingKeys"))?.value).toEqual({ bundle: v2Bundle, version: 2 });
    expect(await readPendingRotation(store)).toBeUndefined();

    // 3. Delayed GET V1 now enters connectKeys transaction: MUST NOT delete pendingKeys V2.
    delayedGetGate.resolve();
    await delayedGet;
    expect((await store.meta.get("pendingKeys"))?.value).toEqual({ bundle: v2Bundle, version: 2 });
    expect(useVault.getState().pendingKeys).toEqual({ bundle: v2Bundle, version: 2 });

    // 4. Same-version content mismatch (version 2 with different bundle) MUST be rejected.
    await expect(connectKeys({ bundle: v1Bundle, version: 2 })).rejects.toThrow(
      "鍵データの差し替えを検出しました",
    );

    // 5. Subsequent unlock converges directly to V2.
    await openVault(recovery);
    expect(useVault.getState().phase).toBe("open");
    expect(useVault.getState().bundle?.vaults[0].keyVersion).toBe(2);
    expect((await store.meta.get("keyVersion"))?.value).toBe(2);
    expect(useVault.getState().items.find((entry) => entry.id === item.id)?.title).toBe(
      "safe across delayed GET V1",
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it("blocks restoring a V1 backup into an account with unapplied V2 pendingKeys even when pendingRotation is cleared", async () => {
  const recovery = await createOpenedLocalVault();
  const store = requireValue(activeStore());
  const v1Bundle = requireValue(useVault.getState().bundle);
  const vaultId = v1Bundle.vaults[0].id;
  const item = createItem();
  item.title = "v1 backup blocked by v2 pendingKeys";
  await save(item);
  const { text: exportedV1 } = await backup(recovery);
  await lockVault();

  const { bundle: v2Bundle } = await rotateVaultWithNewAccessKey(v1Bundle, vaultId, recovery);
  await store.meta.put({ key: "keyVersion", value: 1 });
  await store.meta.put({ key: "pendingKeys", value: { bundle: v2Bundle, version: 2 } });
  expect(await readPendingRotation(store)).toBeUndefined();

  await expect(restore(exportedV1, recovery)).rejects.toThrow(
    "クラウドの鍵で保管庫を解除してから復元してください",
  );
  expect(useVault.getState().phase).toBe("locked");
  expect(await isEditorLockAvailable()).toBe(true);
  expect((await store.meta.get("pendingKeys"))?.value).toEqual({ bundle: v2Bundle, version: 2 });
  expect((await store.bundle())?.vaults[0].keyVersion).toBe(1);
});

it("rejects a delayed rotate V2 response after connectKeys persisted a newer V3 pendingKeys, preserving V3 in IndexedDB", async () => {
  const resetPasskey = setupVirtualPasskey();
  try {
    const {
      recovery,
      store,
      bundle: v1Bundle,
      vaultId,
      confirmation,
      routes,
    } = await setupCloudRotateFixture();
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);

    const v2Temp = await rotateVaultWithNewAccessKey(v1Bundle, vaultId, recovery);
    const { bundle: v3Bundle } = await rotateVaultWithNewAccessKey(
      v2Temp.bundle,
      vaultId,
      recovery,
    );

    const postStarted = createDeferred();
    const delayedV2Response = createDeferred();
    stubDelayedV2WithV3GetFetch(v3Bundle, routes, postStarted, delayedV2Response);

    // 1. Start rotate (V1 -> V2); POST /api/keys is in flight with delayed response.
    const rotating = rotate(vaultId, recovery, confirmation).then(
      () => undefined,
      (error: unknown) => error,
    );
    await postStarted.promise;

    // 2. Another device commits V3, and normal connectKeys persists pendingKeys=V3 (clearing pendingRotation).
    await connectKeys();
    expect((await store.meta.get("pendingKeys"))?.value).toEqual({ bundle: v3Bundle, version: 3 });
    expect(await readPendingRotation(store)).toBeUndefined();

    // 3. Delayed V2 response arrives: rotate MUST fail and MUST NOT overwrite or delete V3 pendingKeys.
    delayedV2Response.resolve();
    expect(await rotating).toBeInstanceOf(Error);
    expect(useVault.getState().phase).toBe("locked");
    expect((await store.meta.get("pendingKeys"))?.value).toEqual({ bundle: v3Bundle, version: 3 });
    expect((await store.bundle())?.vaults[0].keyVersion).toBe(1);
    expect((await store.meta.get("keyVersion"))?.value).toBe(1);
    expect(await isEditorLockAvailable()).toBe(true);
  } finally {
    vi.unstubAllGlobals();
    resetPasskey();
  }
});

it("invalidates in-flight restore and openVault when connectKeys persists V2 pendingKeys before publish", async () => {
  const recovery = await createOpenedLocalVault();
  const store = requireValue(activeStore());
  const v1Bundle = requireValue(useVault.getState().bundle);
  const vaultId = v1Bundle.vaults[0].id;
  const item = createItem();
  item.title = "toctou protected item";
  await save(item);
  const { text: exportedV1 } = await backup(recovery);
  await lockVault();

  const { bundle: v2Bundle } = await rotateVaultWithNewAccessKey(v1Bundle, vaultId, recovery);
  await store.meta.put({ key: "userId", value: v1Bundle.id });
  await store.meta.put({ key: "keyVersion", value: 1 });
  stubStaticKeysGetFetch(v2Bundle, 2);

  try {
    // 1. Pause restore right inside its IndexedDB write, then complete connectKeys V2 concurrently.
    const writeStarted = createDeferred();
    const writeGate = createDeferred();
    const originalGet = store.items.get.bind(store.items);
    vi.spyOn(store.items, "get").mockImplementationOnce((key) =>
      originalGet(key).then(async (result) => {
        writeStarted.resolve();
        await writeGate.promise;
        return result;
      }),
    );

    const restoring = restore(exportedV1, recovery).then(
      () => undefined,
      (error: unknown) => error,
    );
    await writeStarted.promise;
    const syncingDuringRestore = connectKeys();
    writeGate.resolve();
    expect(await restoring).toBeInstanceOf(Error);
    await syncingDuringRestore;
    expect(useVault.getState().phase).toBe("locked");
    expect((await store.meta.get("pendingKeys"))?.value).toEqual({ bundle: v2Bundle, version: 2 });
    expect(await isEditorLockAvailable()).toBe(true);

    // 2. Clear pendingKeys, then pause openVault before activation commit and complete connectKeys V2.
    await store.meta.delete("pendingKeys");
    useVault.setState({ pendingKeys: undefined });
    const decryptStarted = createDeferred();
    const decryptGate = createDeferred();
    const originalDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "decrypt").mockImplementationOnce(async (...args) => {
      decryptStarted.resolve();
      await decryptGate.promise;
      return originalDecrypt(...args);
    });

    const opening = openVault(recovery).then(
      () => undefined,
      (error: unknown) => error,
    );
    await decryptStarted.promise;
    await connectKeys();
    decryptGate.resolve();

    expect(await opening).toBeInstanceOf(Error);
    expect(useVault.getState().phase).toBe("locked");
    expect((await store.meta.get("pendingKeys"))?.value).toEqual({ bundle: v2Bundle, version: 2 });
    expect(await isEditorLockAvailable()).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});

function createEditorLockManager(runtime: VaultRuntime) {
  return new EditorLockManager(runtime, (epoch) => {
    if (epoch !== runtime.lockGeneration) throw new Error("保管庫はロックされています");
  });
}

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

function spyPauseDeleteDatabaseOnce() {
  const started = createDeferred();
  const gate = createDeferred();
  const originalDeleteDb = indexedDB.deleteDatabase.bind(indexedDB);
  vi.spyOn(indexedDB, "deleteDatabase").mockImplementationOnce((name) => {
    started.resolve();
    const request = originalDeleteDb(name);
    const originalAdd = request.addEventListener.bind(request);
    let heldSuccess: EventListenerOrEventListenerObject | null = null;
    Object.defineProperty(request, "onsuccess", {
      configurable: true,
      set(handler: ((this: IDBOpenDBRequest, ev: Event) => unknown) | null) {
        if (!handler) return;
        heldSuccess = handler;
        gate.promise
          .then(() => {
            if (typeof heldSuccess === "function") heldSuccess.call(request, new Event("success"));
            return true;
          })
          .catch(() => {});
      },
      get() {
        return heldSuccess;
      },
    });
    originalAdd("error", () => {});
    return request;
  });
  return { started, gate };
}

function spyDelayedSecondBundle(
  store: NonNullable<ReturnType<typeof activeStore>>,
  first: Awaited<ReturnType<NonNullable<ReturnType<typeof activeStore>>["bundle"]>>,
  second: Awaited<ReturnType<NonNullable<ReturnType<typeof activeStore>>["bundle"]>>,
) {
  const started = createDeferred();
  const gate = createDeferred();
  let bundleCalls = 0;
  vi.spyOn(store, "bundle").mockImplementation(async () => {
    bundleCalls++;
    if (bundleCalls === 1) return first;
    started.resolve();
    await gate.promise;
    return second;
  });
  return { started, gate };
}

function stubAbortingKeysPostFetch(
  routes: Map<string, () => Response>,
  originalFetch: typeof fetch,
  uploadStarted: ReturnType<typeof createDeferred>,
  onSignal: (signal: AbortSignal | undefined) => void,
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = requestPath(input);
      if (path === "/api/keys" && init?.method === "POST") {
        onSignal(init.signal ?? undefined);
        uploadStarted.resolve();
        return new Promise<Response>((_, reject) => {
          init.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }
      return routes.get(path)?.() ?? originalFetch(input, init);
    }),
  );
}

function stubCommitThenAbortKeysFetch(
  bundle: v.InferOutput<typeof keyBundleSchema>,
  routes: Map<string, () => Response>,
  uploadCommitted: ReturnType<typeof createDeferred>,
) {
  let serverState = { bundle, version: 1 };
  const originalFetch = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = requestPath(input);
      if (path === "/api/keys" && init?.method === "POST") {
        const parsed = parseBody(init.body, v.object({ bundle: keyBundleSchema }));
        serverState = { bundle: parsed.bundle, version: 2 };
        uploadCommitted.resolve();
        return new Promise<Response>((_, reject) => {
          init.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }
      if (path === "/api/keys" || path === "/api/keys/fence") return Response.json(serverState);
      return routes.get(path)?.() ?? originalFetch(input, init);
    }),
  );
}

function stubCommitThenDropKeysFetch(
  bundle: v.InferOutput<typeof keyBundleSchema>,
  routes: Map<string, () => Response>,
) {
  let serverState = { bundle, version: 1 };
  const originalFetch = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = requestPath(input);
      if (path === "/api/keys" && init?.method === "POST") {
        const parsed = parseBody(init.body, v.object({ bundle: keyBundleSchema }));
        serverState = { bundle: parsed.bundle, version: 2 };
        throw new TypeError("Failed to fetch");
      }
      if (path === "/api/keys" || path === "/api/keys/fence") return Response.json(serverState);
      return routes.get(path)?.() ?? originalFetch(input, init);
    }),
  );
}

function stubFenceRaceKeysFetch(
  bundle: v.InferOutput<typeof keyBundleSchema>,
  routes: Map<string, () => Response>,
  postDispatched: ReturnType<typeof createDeferred>,
) {
  let serverState = { bundle, version: 1 };
  let pendingServerCommit: (() => void) | undefined;
  const originalFetch = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = requestPath(input);
      if (path === "/api/keys" && init?.method === "POST") {
        const parsed = parseBody(init.body, v.object({ bundle: keyBundleSchema }));
        pendingServerCommit = () => {
          if (serverState.version === 1) serverState = { bundle: parsed.bundle, version: 2 };
        };
        postDispatched.resolve();
        return new Promise<Response>((_, reject) => {
          init.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }
      if (path === "/api/keys/fence") {
        const parsed = parseBody(init?.body, v.object({ baseVersion: v.number() }));
        if (serverState.version === parsed.baseVersion) {
          serverState = { bundle: serverState.bundle, version: serverState.version + 1 };
        }
        return Response.json(serverState);
      }
      if (path === "/api/keys") return Response.json(serverState);
      return routes.get(path)?.() ?? originalFetch(input, init);
    }),
  );
  return {
    runPendingCommit: () => {
      pendingServerCommit?.();
    },
  };
}

function stubDelayed403KeysPostFetch(
  routes: Map<string, () => Response>,
  postDispatched: ReturnType<typeof createDeferred>,
  delayedReject: ReturnType<typeof createDeferred>,
) {
  const originalFetch = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = requestPath(input);
      if (path === "/api/keys" && init?.method === "POST") {
        postDispatched.resolve();
        await delayedReject.promise;
        return Response.json({ error: "REAUTH_REQUIRED" }, { status: 403 });
      }
      return routes.get(path)?.() ?? originalFetch(input, init);
    }),
  );
}

function stubVersionedFenceFetch(bundle: v.InferOutput<typeof keyBundleSchema>) {
  let fenceCalls = 0;
  let serverVersion = 1;
  const originalFetch = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = requestPath(input);
      if (path === "/api/keys/fence" && init?.method === "POST") {
        fenceCalls++;
        serverVersion++;
        return Response.json({ bundle, version: serverVersion });
      }
      if (path === "/api/keys" && init?.method === "POST") {
        if (parseBaseVersion(init.body) !== serverVersion) {
          return Response.json({ error: "KEY_CONFLICT" }, { status: 409 });
        }
        serverVersion++;
        return Response.json({ version: serverVersion });
      }
      return originalFetch(input, init);
    }),
  );
  return {
    getFenceCalls: () => fenceCalls,
    getServerVersion: () => serverVersion,
  };
}

function stubDelayedKeysGetFetch(
  bundle: v.InferOutput<typeof keyBundleSchema>,
  started: ReturnType<typeof createDeferred>,
  gate: ReturnType<typeof createDeferred>,
) {
  const originalFetch = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (requestPath(input) === "/api/keys") {
        started.resolve();
        await gate.promise;
        return Response.json({ bundle, version: 1 });
      }
      return originalFetch(input, init);
    }),
  );
}

function stubDelayedV2WithV3GetFetch(
  v3Bundle: v.InferOutput<typeof keyBundleSchema>,
  routes: Map<string, () => Response>,
  postStarted: ReturnType<typeof createDeferred>,
  delayedV2Response: ReturnType<typeof createDeferred>,
) {
  const originalFetch = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = requestPath(input);
      if (path === "/api/keys" && init?.method === "POST") {
        postStarted.resolve();
        await delayedV2Response.promise;
        return Response.json({ version: 2 });
      }
      if (path === "/api/keys") return Response.json({ bundle: v3Bundle, version: 3 });
      return routes.get(path)?.() ?? originalFetch(input, init);
    }),
  );
}

function stubStaticKeysGetFetch(bundle: v.InferOutput<typeof keyBundleSchema>, version: number) {
  const originalFetch = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (requestPath(input) === "/api/keys") {
        return Response.json({ bundle, version });
      }
      return originalFetch(input, init);
    }),
  );
}
