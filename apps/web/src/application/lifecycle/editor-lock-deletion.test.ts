import { expect, it, vi } from "vite-plus/test";
import { EDITOR_LOCK_HELD_MESSAGE } from "@/application/lifecycle/editor-lock.client";
import {
  activeStore,
  backup,
  closeLocalAccount,
  deleteLocalData,
  createLocalVault,
  generateRecoveryKey,
  lockVault,
  openVault,
  restore,
  rotate,
  save,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../../../../../packages/core/src/index";
import { requireValue } from "../../../../../packages/shared/src/index";
import { accountStoreExists, readAccountRegistry } from "../../../../../packages/storage/src/index";
import {
  setupVirtualPasskey,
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
    expect(useVault.getState().session).toStrictEqual(approvedSession);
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
