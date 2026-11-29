import { afterEach, expect, it, vi } from "vite-plus/test";
import { assertKeyCommitAllowed, readKeyState } from "@/application/account/key-state.client";
import { EDITOR_LOCK_HELD_MESSAGE } from "@/application/lifecycle/editor-lock.client";
import {
  activeStore,
  closeAccountStore,
  connectKeys,
  generateRecoveryKey,
  lockVault,
  openAccountStore,
  openVault,
  save,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../../../../../packages/core/src/index";
import { rotateVaultWithNewAccessKey, setupVault } from "../../../../../packages/crypto/src/index";
import { requireValue } from "../../../../../packages/shared/src/index";
import {
  createAccountStore,
  deleteAllAccountStores,
  registerAccount,
} from "../../../../../packages/storage/src/index";

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function isEditorLockAvailable() {
  let available = false;
  await navigator.locks.request("veylo-editor", { ifAvailable: true }, (lock) => {
    available = Boolean(lock);
  });
  return available;
}

async function createSameOriginFrame(): Promise<{
  frame: HTMLIFrameElement;
  win: Window;
  destroy: () => void;
}> {
  const frame = document.createElement("iframe");
  frame.src = "about:blank";
  document.body.appendChild(frame);
  const win = requireValue(frame.contentWindow);
  return {
    frame,
    win,
    destroy: () => {
      frame.remove();
    },
  };
}

async function createOpenedCloudVault() {
  const created = await setupVault(generateRecoveryKey());
  created.vakBytes.fill(0);
  const store = await openAccountStore(created.bundle.id);
  registerAccount(created.bundle.id, "cloud", true);
  await store.meta.put({ key: "bundle", value: created.bundle });
  await store.meta.put({ key: "userId", value: created.bundle.id });
  await store.meta.put({ key: "keyVersion", value: 1 });
  useVault.reset({
    phase: "locked",
    bundle: created.bundle,
    accountId: created.bundle.id,
    accountKind: "cloud",
    session: {
      userId: created.bundle.id,
      deviceId: crypto.randomUUID(),
      approved: true,
    },
  });
  await openVault(created.recoveryKey);
  return {
    recoveryKey: created.recoveryKey,
    bundleV1: created.bundle,
    vaultId: created.bundle.vaults[0].id,
    accountId: created.bundle.id,
    store,
  };
}

afterEach(async () => {
  await lockVault(false, false);
  closeAccountStore();
  await deleteAllAccountStores();
  localStorage.clear();
  useVault.reset();
  vi.restoreAllMocks();
});

it("maintains monotonic UI publication when V3 finishes while V2 is waiting on delayed lockVault teardown", async () => {
  const { recoveryKey, bundleV1, vaultId, store } = await createOpenedCloudVault();
  const rotatedV2 = await rotateVaultWithNewAccessKey(bundleV1, vaultId, recoveryKey);
  rotatedV2.vakBytes.fill(0);
  const rotatedV3 = await rotateVaultWithNewAccessKey(rotatedV2.bundle, vaultId, recoveryKey);
  rotatedV3.vakBytes.fill(0);

  // Hold an active write so V2's lockVault() pauses during storage drain.
  const writeStarted = createDeferred();
  const writeGate = createDeferred();
  const realSave = store.save.bind(store);
  vi.spyOn(store, "save").mockImplementationOnce(async (item) => {
    writeStarted.resolve();
    await writeGate.promise;
    return realSave(item);
  });

  const item = createItem();
  item.title = "in-flight save during key updates";
  const pendingSave = save(item);
  await writeStarted.promise;

  // V2 arrives while open -> persists V2 pendingKeys and awaits lockVault() (blocked on pendingSave).
  const v2Connect = connectKeys({ bundle: rotatedV2.bundle, version: 2 });
  await expect.poll(async () => (await readKeyState(store)).pendingKeys?.version).toBe(2);

  // V3 arrives while V2 is still waiting on lockVault() -> persists V3 pendingKeys.
  const v3Connect = connectKeys({ bundle: rotatedV3.bundle, version: 3 });
  await expect.poll(async () => (await readKeyState(store)).pendingKeys?.version).toBe(3);

  // Release the delayed write so both V2 and V3 finish reconciling.
  writeGate.resolve();
  await Promise.all([pendingSave, v2Connect, v3Connect]);

  // UI and IndexedDB must both reflect V3 (V2 finishing late must never overwrite V3).
  expect(useVault.getState().phase).toBe("locked");
  expect(useVault.getState().pendingKeys?.version).toBe(3);
  expect((await readKeyState(store)).pendingKeys?.version).toBe(3);
  expect(await isEditorLockAvailable()).toBe(true);
});

it("invalidates an open V1 tab via BroadcastChannel when an independent browser context writes V2 pendingKeys to shared IndexedDB", async () => {
  const { recoveryKey, bundleV1, vaultId, accountId, store } = await createOpenedCloudVault();
  const item = createItem();
  item.title = "persisted before cross-context key update";
  await save(item);

  const rotatedV2 = await rotateVaultWithNewAccessKey(bundleV1, vaultId, recoveryKey);
  rotatedV2.vakBytes.fill(0);

  const peer = await createSameOriginFrame();
  try {
    // Independent context writes V2 pendingKeys directly to the shared real IndexedDB and notifies peers.
    const peerStore = createAccountStore(accountId);
    await peerStore.open();
    try {
      await peerStore.meta.put({
        key: "pendingKeys",
        value: { bundle: rotatedV2.bundle, version: 2 },
      });
    } finally {
      peerStore.close();
    }
    const peerChannel = new BroadcastChannel("veylo-vault");
    const post = peerChannel.postMessage.bind(peerChannel);
    post({ type: "keys-updated", accountId });
    peerChannel.close();

    await expect.poll(() => useVault.getState().phase).toBe("locked");
    expect(useVault.getState().pendingKeys?.version).toBe(2);
    expect(await isEditorLockAvailable()).toBe(true);

    // Re-unlocking converges cleanly to V2 and decrypts existing items.
    await openVault(recoveryKey);
    expect(useVault.getState().phase).toBe("open");
    expect(useVault.getState().pendingKeys).toBeUndefined();
    expect((await readKeyState(store)).keyVersion).toBe(2);
    expect(useVault.getState().items.some((entry) => entry.id === item.id)).toBe(true);
  } finally {
    peer.destroy();
  }
});

it("invalidates an open V1 tab on a stale GET V1 response when another context already wrote V2 pendingKeys without broadcast", async () => {
  const { recoveryKey, bundleV1, vaultId, accountId, store } = await createOpenedCloudVault();
  const rotatedV2 = await rotateVaultWithNewAccessKey(bundleV1, vaultId, recoveryKey);
  rotatedV2.vakBytes.fill(0);

  // Another context writes V2 pendingKeys directly into shared IndexedDB without broadcasting.
  const peerStore = createAccountStore(accountId);
  await peerStore.open();
  try {
    await peerStore.meta.put({
      key: "pendingKeys",
      value: { bundle: rotatedV2.bundle, version: 2 },
    });
  } finally {
    peerStore.close();
  }

  // Main tab receives a stale V1 key response while still open on V1.
  await connectKeys({ bundle: bundleV1, version: 1 });

  // Stale response must NOT preserve V1 open state or overwrite V2 pendingKeys.
  expect(useVault.getState().phase).toBe("locked");
  expect(useVault.getState().pendingKeys?.version).toBe(2);
  expect((await readKeyState(store)).pendingKeys?.version).toBe(2);
  expect(await isEditorLockAvailable()).toBe(true);
});

it("does not interrupt an in-flight V2 pendingKeys unlock when a duplicate GET V2 arrives", async () => {
  const { recoveryKey, bundleV1, vaultId, store } = await createOpenedCloudVault();
  const item = createItem();
  item.title = "survives duplicate V2 GET during unlock";
  await save(item);

  const rotatedV2 = await rotateVaultWithNewAccessKey(bundleV1, vaultId, recoveryKey);
  rotatedV2.vakBytes.fill(0);

  await connectKeys({ bundle: rotatedV2.bundle, version: 2 });
  expect(useVault.getState().phase).toBe("locked");
  expect(useVault.getState().pendingKeys?.version).toBe(2);

  // Pause V2 unlock inside itemsByVault (verifyLocalKeys / openLocalPages) while transition is active.
  const readStarted = createDeferred();
  const readGate = createDeferred();
  const realItemsByVault = store.itemsByVault.bind(store);
  vi.spyOn(store, "itemsByVault").mockImplementationOnce(async (id) => {
    readStarted.resolve();
    await readGate.promise;
    return realItemsByVault(id);
  });

  const unlocking = openVault(recoveryKey);
  await readStarted.promise;

  // Duplicate GET V2 completes while V2 unlock transition is active.
  await connectKeys({ bundle: rotatedV2.bundle, version: 2 });
  readGate.resolve();
  await unlocking;

  expect(useVault.getState().phase).toBe("open");
  expect(useVault.getState().pendingKeys).toBeUndefined();
  expect((await readKeyState(store)).keyVersion).toBe(2);
  expect(await isEditorLockAvailable()).toBe(false);
});

it("enforces direct key commit monotonicity against newer V3 pendingKeys even without lockGeneration change", async () => {
  const { recoveryKey, bundleV1, vaultId, store } = await createOpenedCloudVault();
  const rotatedV2 = await rotateVaultWithNewAccessKey(bundleV1, vaultId, recoveryKey);
  rotatedV2.vakBytes.fill(0);
  const rotatedV3 = await rotateVaultWithNewAccessKey(rotatedV2.bundle, vaultId, recoveryKey);
  rotatedV3.vakBytes.fill(0);

  await store.meta.put({
    key: "pendingKeys",
    value: { bundle: rotatedV3.bundle, version: 3 },
  });

  // Direct commit check for V2 (no lockVault / same epoch) must reject and keep V3 intact.
  await expect(
    store.transaction("rw", store.meta, () =>
      assertKeyCommitAllowed({
        store,
        bundle: rotatedV2.bundle,
        version: 2,
        verified: undefined,
      }),
    ),
  ).rejects.toThrow("別の端末で鍵が更新されました");

  // Same-version substitution with a different V3 bundle must also be rejected.
  const forgedV3 = await rotateVaultWithNewAccessKey(rotatedV2.bundle, vaultId, recoveryKey);
  forgedV3.vakBytes.fill(0);
  await expect(
    store.transaction("rw", store.meta, () =>
      assertKeyCommitAllowed({
        store,
        bundle: forgedV3.bundle,
        version: 3,
        verified: undefined,
      }),
    ),
  ).rejects.toThrow("鍵データの差し替えを検出しました");

  const snapshot = await readKeyState(store);
  expect(snapshot.keyVersion).toBe(1);
  expect(snapshot.pendingKeys?.version).toBe(3);
  expect(JSON.stringify(snapshot.pendingKeys?.bundle)).toBe(JSON.stringify(rotatedV3.bundle));
});

it("enforces cross-context Web Lock exclusion with an independent iframe and recovers automatically on abnormal context termination", async () => {
  const { recoveryKey, store } = await createOpenedCloudVault();
  const item = createItem();
  item.title = "preserved across cross-context crash recovery";
  await save(item);
  await lockVault(false, false);

  const peer = await createSameOriginFrame();
  const peerHeld = createDeferred();
  try {
    // Acquire veylo-editor from the independent iframe's own Navigator.locks realm (distinct clientId).
    const peerLocks = peer.win.navigator.locks;
    peerLocks
      .request("veylo-editor", () => {
        peerHeld.resolve();
        return new Promise<void>(() => {
          // Intentionally never resolve: simulates an active tab that later crashes/terminates abruptly.
        });
      })
      .catch(() => {});
    await peerHeld.promise;

    // Main tab must be rejected honestly without touching IndexedDB.
    await expect(openVault(recoveryKey)).rejects.toThrow(EDITOR_LOCK_HELD_MESSAGE);
    expect(useVault.getState().phase).toBe("locked");
    expect((await store.items.get(item.id))?.id).toBe(item.id);
    expect(await isEditorLockAvailable()).toBe(false);

    // Abnormally terminate the holding context without releasing the lock gracefully.
    peer.destroy();

    // Browser automatically reclaims the dead context's Web Lock; retry succeeds cleanly.
    await expect.poll(() => isEditorLockAvailable()).toBe(true);
    await openVault(recoveryKey);
    expect(useVault.getState().phase).toBe("open");
    expect(useVault.getState().items.some((entry) => entry.id === item.id)).toBe(true);
    expect(activeStore()).toBe(store);
  } finally {
    peer.destroy();
  }
});
