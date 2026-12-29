import { assert, expect, it, vi } from "vite-plus/test";
import { subscribeBrowserLifecycle } from "@/application/lifecycle/browser-lifecycle.client";
import {
  EDITOR_LOCK_HELD_MESSAGE,
  EditorLockManager,
} from "@/application/lifecycle/editor-lock.client";
import { VaultRuntime } from "@/application/vault-state.client";
import {
  activeStore,
  closeLocalAccount,
  lockVault,
  openLocalAccount,
  openVault,
  save,
  updatePage,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../../../../../packages/core/src/index";
import { requireValue } from "../../../../../packages/shared/src/index";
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

function createEditorLockManager(runtime: VaultRuntime) {
  return new EditorLockManager(runtime, (epoch) => {
    if (epoch !== runtime.lockGeneration) throw new Error("保管庫はロックされています");
  });
}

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
    expect(Boolean(first?.acquired)).not.toBe(Boolean(second?.acquired));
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
