import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { VaultAccountLogout } from "@/application/account/vault-account-logout.client";
import { VaultRuntime, useVault } from "@/application/vault-state.client";
import { ApiError, api } from "@veylo/api-client";
import {
  createAccountStore,
  deleteAccountStore,
  readAccountRegistry,
  registerAccount,
  removeAccountRecord,
  setActiveAccount,
  setPendingLogout,
} from "@veylo/storage";

const createdAccounts: string[] = [];

function createFixture() {
  const runtime = new VaultRuntime();
  const clearPendingPasskey = vi.fn();
  const actions = {
    documents: { clearPages: vi.fn() },
    sync: { resetSyncQueue: vi.fn() },
    transition: {
      acquireEditor: vi.fn(async () => ({ owner: Symbol("test-owner"), acquired: true })),
      releaseEditor: vi.fn(async () => undefined),
      retainEditor: vi.fn(),
      runLifecycleTransition: async <T>(
        _epoch: number,
        work: (ctx: { advanceEpoch: (next: number) => void; signal: AbortSignal }) => Promise<T>,
      ) => work({ advanceEpoch: () => undefined, signal: new AbortController().signal }),
      runTeardown: vi.fn(async (work: () => unknown) => {
        await work();
      }),
    },
  };
  const logout = new VaultAccountLogout(runtime, actions, clearPendingPasskey);
  return { runtime, actions, clearPendingPasskey, logout };
}

beforeEach(() => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
});

afterEach(async () => {
  useVault.reset();
  vi.restoreAllMocks();
  setPendingLogout(null);
  setActiveAccount(null);
  while (createdAccounts.length > 0) {
    const id = createdAccounts.pop();
    if (!id) continue;
    removeAccountRecord(id);
    await deleteAccountStore(id);
  }
});

it("blocks logout when dirty pages or saveFailed exist and completes online cloud logout", async () => {
  const { runtime, actions, clearPendingPasskey, logout } = createFixture();
  const accountId = crypto.randomUUID();
  createdAccounts.push(accountId);
  registerAccount(accountId, "cloud");
  setActiveAccount(accountId);
  runtime.accountId = accountId;

  useVault.reset({
    phase: "open",
    accountId,
    accountKind: "cloud",
    session: { userId: accountId, deviceId: crypto.randomUUID(), approved: true },
  });

  // Dirty page blocks logout
  runtime.dirtyPages.set("page-1", 1);
  await expect(logout.logout()).rejects.toThrow("保存できていない変更があります");
  runtime.dirtyPages.clear();

  // saveFailed blocks logout
  useVault.setState({ saveFailed: true });
  await expect(logout.logout()).rejects.toThrow("保存できていない変更があります");
  useVault.setState({ saveFailed: false });

  // Complete cloud logout cleans sockets, keys, pendingLogout, activeAccount
  const stopWatching = vi.fn();
  const stopWatchingDevices = vi.fn();
  runtime.stopWatching = stopWatching;
  runtime.stopWatchingDevices = stopWatchingDevices;
  const logoutSpy = vi.spyOn(api.v1, "logout").mockResolvedValue(undefined);

  await logout.logout();

  expect(logoutSpy).toHaveBeenCalledTimes(1);
  expect(stopWatching).toHaveBeenCalledTimes(1);
  expect(stopWatchingDevices).toHaveBeenCalledTimes(1);
  expect(clearPendingPasskey).toHaveBeenCalled();
  expect(actions.sync.resetSyncQueue).toHaveBeenCalled();
  expect(actions.documents.clearPages).toHaveBeenCalled();
  expect(useVault.getState().phase).toBe("setup");
  expect(readAccountRegistry().pendingLogoutAccountId).toBeNull();
  expect(readAccountRegistry().activeAccountId).toBeNull();
});

it("handles offline logout, 401 logout, and 500 server logout errors", async () => {
  const { runtime, logout } = createFixture();
  const accountId = crypto.randomUUID();
  createdAccounts.push(accountId);
  registerAccount(accountId, "cloud");
  runtime.accountId = accountId;
  useVault.reset({
    phase: "open",
    accountId,
    accountKind: "cloud",
    session: { userId: accountId, deviceId: crypto.randomUUID(), approved: true },
  });

  // Offline fails with offline error and leaves pendingLogout set
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await expect(logout.logout()).rejects.toThrow("オンラインに戻ってから再試行してください");
  expect(runtime.retryInitialization).toBe(true);
  expect(readAccountRegistry().pendingLogoutAccountId).toBe(accountId);

  // Server 500 propagates error
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  const logoutSpy = vi
    .spyOn(api.v1, "logout")
    .mockRejectedValueOnce(new ApiError(500, { error: "SERVER_ERROR" }));
  await expect(logout.logout()).rejects.toThrow("API: 500");

  // Server 401 is treated as already logged out
  logoutSpy.mockRejectedValueOnce(new ApiError(401, { error: "UNAUTHORIZED" }));
  await logout.logout();
  expect(useVault.getState().phase).toBe("setup");
  expect(runtime.serverSessionConfirmedEnded).toBe(true);
});

it("handles remote logout-start, remote logout, and remote delete-local events", async () => {
  const { runtime, logout } = createFixture();
  const accountId = crypto.randomUUID();
  const otherId = crypto.randomUUID();
  createdAccounts.push(accountId);
  registerAccount(accountId, "cloud");
  setActiveAccount(accountId);
  runtime.accountId = accountId;
  useVault.reset({
    phase: "open",
    accountId,
    bundle: {
      v: 1,
      id: accountId,
      kdf: null,
      vaults: [
        {
          id: crypto.randomUUID(),
          kind: "notes",
          keyVersion: 1,
          master: { v: 1, iv: "A".repeat(16), data: "A".repeat(64) },
          recovery: { v: 1, iv: "A".repeat(16), data: "A".repeat(64) },
          previous: [],
        },
      ],
    },
  });

  // Different accountId is ignored
  await logout.handleRemoteLogoutStart(otherId);
  expect(useVault.getState().phase).toBe("open");

  await logout.handleRemoteLogout(otherId);
  expect(useVault.getState().phase).toBe("open");

  await logout.handleRemoteDeleteLocal(otherId);
  expect(useVault.getState().phase).toBe("open");

  // Matching accountId transitions to locked on logout-start
  await logout.handleRemoteLogoutStart(accountId);
  expect(useVault.getState().phase).toBe("locked");
  expect(useVault.getState().pendingLogout).toBe(true);

  // Matching accountId transitions to setup on remote logout and clears active account
  await logout.handleRemoteLogout(accountId);
  expect(useVault.getState().phase).toBe("setup");
  expect(readAccountRegistry().activeAccountId).toBeNull();

  // Matching accountId transitions to setup on remote delete-local
  useVault.setState({ phase: "open" });
  await logout.handleRemoteDeleteLocal(accountId);
  expect(useVault.getState().phase).toBe("setup");
});

it("deletes local data both when editor lock is held or unheld and handles offline best-effort logout", async () => {
  const { runtime, actions, logout } = createFixture();
  const accountId = crypto.randomUUID();
  createdAccounts.push(accountId);
  registerAccount(accountId, "cloud");
  setActiveAccount(accountId);
  runtime.accountId = accountId;
  runtime.store = createAccountStore(accountId);
  useVault.reset({
    phase: "open",
    accountId,
    accountKind: "cloud",
    session: { userId: accountId, deviceId: crypto.randomUUID(), approved: true },
  });

  // Offline best-effort server logout leaves pendingLogout = true while still wiping local store
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await logout.deleteLocalData();
  expect(actions.transition.acquireEditor).toHaveBeenCalledTimes(1);
  expect(actions.transition.releaseEditor).toHaveBeenCalledTimes(1);
  expect(useVault.getState().phase).toBe("setup");
  expect(useVault.getState().pendingLogout).toBe(true);
  expect(readAccountRegistry().accounts.some((entry) => entry.id === accountId)).toBe(false);

  // Online deleteLocalData with already-held editor lock and no accountId
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  vi.spyOn(api.v1, "logout").mockRejectedValueOnce(new ApiError(401, { error: "UNAUTHORIZED" }));
  runtime.accountId = null;
  runtime.editorLock = {
    status: "held",
    epoch: 0,
    owner: Symbol("held-owner"),
    release: () => undefined,
    released: Promise.resolve(),
  };
  useVault.reset({
    phase: "locked",
    pendingKeys: {
      version: 1,
      bundle: { v: 1, id: crypto.randomUUID(), kdf: null, vaults: [] },
    },
  });
  await logout.deleteLocalData();
  expect(useVault.getState().phase).toBe("setup");
  expect(useVault.getState().pendingLogout).toBe(false);
});
