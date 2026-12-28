import * as v from "valibot";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { finishVaultLock } from "@/application/lifecycle/vault-lock.client";
import { VaultRuntime, useVault } from "@/application/vault-state.client";
import { keyBundleSchema } from "@veylo/shared";
import legacy from "../../../../../tests/fixtures/legacy-backup.json";

function lockActions() {
  const resetSyncQueue = vi.fn();
  const clearPages = vi.fn();
  const retainEditor = vi.fn();
  const releaseEditor = vi.fn(async () => {});
  return {
    resetSyncQueue,
    clearPages,
    retainEditor,
    releaseEditor,
    actions: {
      sync: { resetSyncQueue },
      documents: { clearPages },
      transition: { retainEditor, releaseEditor },
    },
  };
}

let runtime: VaultRuntime;
beforeEach(() => {
  runtime = new VaultRuntime();
  useVault.reset();
});
afterEach(() => {
  runtime.lockChannel?.close();
  useVault.reset();
});

it("clears keys and state, releases the editor and reports unsaved edits", async () => {
  const bundle = v.parse(keyBundleSchema, legacy.bundle);
  const algorithm = { name: "AES-GCM", length: 256 };
  const key = await crypto.subtle.generateKey(algorithm, false, ["encrypt"]);
  runtime.keys.set(bundle.id, key);
  runtime.sealedVak = { key, envelope: bundle.vaults[0].master, keyVersion: 1 };
  runtime.dirtyPages.set("page", 1);
  useVault.setState({
    phase: "open",
    bundle,
    selected: "page",
    workspaceId: "workspace",
    accountDisplayName: "Private",
    conflicts: 2,
    approvalNotice: "notice",
  });
  const mocks = lockActions();
  const locked = vi.fn();
  window.addEventListener("veylo:locked", locked, { once: true });
  try {
    await finishVaultLock(runtime, mocks.actions, false);
    expect(runtime.keys.size).toBe(0);
    expect(runtime.sealedVak).toBeUndefined();
    expect(runtime.generation).toBe(1);
    expect(mocks.resetSyncQueue).toHaveBeenCalledTimes(1);
    expect(mocks.clearPages).toHaveBeenCalledTimes(1);
    expect(mocks.releaseEditor).toHaveBeenCalledTimes(1);
    expect(mocks.retainEditor).not.toHaveBeenCalled();
    expect(useVault.getState()).toMatchObject({
      phase: "locked",
      items: [],
      selected: null,
      workspaceId: null,
      workspaces: [],
      conflicts: 0,
      accountDisplayName: undefined,
      approvalNotice: undefined,
    });
    expect(useVault.getState().error).toContain("保存できていない変更");
    expect(locked).toHaveBeenCalledTimes(1);
  } finally {
    window.removeEventListener("veylo:locked", locked);
  }
});

it("retains the editor and returns to setup without keys", () => {
  runtime.lockGeneration = 4;
  const mocks = lockActions();
  expect(finishVaultLock(runtime, mocks.actions, true)).toBeUndefined();
  expect(mocks.retainEditor).toHaveBeenCalledExactlyOnceWith(4);
  expect(mocks.releaseEditor).not.toHaveBeenCalled();
  expect(useVault.getState()).toMatchObject({ phase: "setup", error: "" });
});

it("keeps a vault with pending keys locked", async () => {
  const bundle = v.parse(keyBundleSchema, legacy.bundle);
  useVault.setState({ pendingKeys: { bundle, version: 1 } });
  await finishVaultLock(runtime, lockActions().actions, false);
  expect(useVault.getState().phase).toBe("locked");
});
