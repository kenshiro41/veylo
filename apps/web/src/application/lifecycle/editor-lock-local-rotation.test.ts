import { assert, expect, it, vi } from "vite-plus/test";
import { EDITOR_LOCK_HELD_MESSAGE } from "@/application/lifecycle/editor-lock.client";
import {
  activeStore,
  closeLocalAccount,
  createLocalVault,
  generateRecoveryKey,
  history,
  lockVault,
  openVault,
  rotate,
  save,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../../../../../packages/core/src/index";
import { rotateVaultWithNewAccessKey } from "../../../../../packages/crypto/src/index";
import { requireValue } from "../../../../../packages/shared/src/index";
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
