import * as v from "valibot";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("@/application/account/passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import { passkey } from "@/application/account/passkey-mock";
import { loadDeviceIdentity } from "@/application/devices/device-identity.client";
import {
  devicePin,
  loadDeviceTrust,
  saveDevicePin,
} from "@/application/devices/device-trust.client";
import {
  activeStore,
  backup,
  closeAccountStore,
  closeLocalAccount,
  connect,
  createLocalVault,
  createSyncedVault,
  deleteLocalData,
  history,
  initialize,
  lockVault,
  logout,
  openAccountStore,
  openLocalAccount,
  openVault,
  pageDocument,
  restore,
  save,
  syncNow,
  unlockWithPasskey,
  updatePage,
  uploadAttachment,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../packages/core/src/index";
import { encode, generateDeviceKeyPair, generateRecoveryKey } from "../packages/crypto/src/index";
import {
  type SyncEvent,
  keyBundleSchema,
  mutationSchema,
  type KeyBundle,
} from "../packages/shared/src/index";
import {
  accountDbName,
  accountStoreExists,
  createAccountStore,
  deleteAllAccountStores,
  readAccountRegistry,
  registerAccount,
  setPendingLogout,
} from "../packages/storage/src/index";
import { syncPullResponse } from "./fixtures/encrypted";
import { jsonBody, requestPath } from "./fixtures/http";
import { VirtualPasskeyAuthenticator } from "./fixtures/local-passkey";
import { requireValue } from "./fixtures/required";

const prf = (id: string, byte: number, userId?: string) => ({
  id,
  ...(userId ? { response: { userHandle: encode(new TextEncoder().encode(userId)) } } : {}),
  clientExtensionResults: {
    prf: { results: { first: new Uint8Array(32).fill(byte).buffer } },
  },
});

interface CloudAccountSpec {
  id: string;
  deviceId: string;
  credId: string;
  credByte: number;
  bundle?: KeyBundle;
  version: number;
  events: SyncEvent[];
}

function createMultiAccountServer(accounts: Record<string, CloudAccountSpec>) {
  let activeSession: { userId: string; deviceId: string } | null = null;
  let pendingLoginAccount: CloudAccountSpec | undefined;

  const findById = (id: string) => Object.values(accounts).find((entry) => entry.id === id);

  function registerOptions(init?: RequestInit) {
    const body = jsonBody(init);
    const bundleId = typeof body.bundleId === "string" ? body.bundleId : undefined;
    const spec = Object.values(accounts).find((entry) => !entry.id);
    if (spec && bundleId) spec.id = bundleId;
    const target = (bundleId ? findById(bundleId) : undefined) ?? Object.values(accounts)[0];
    pendingLoginAccount = target;
    return Response.json({
      challenge: "reg-ch",
      expiresInMs: 300000,
      rp: { name: "Veylo" },
      user: { id: "u", name: "u", displayName: "u" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      deviceId: target.deviceId,
    });
  }

  function registerVerify(init?: RequestInit) {
    const body = jsonBody(init);
    const bundle = v.parse(keyBundleSchema, body.bundle);
    const target = requireValue(pendingLoginAccount);
    target.id = bundle.id;
    target.bundle = bundle;
    activeSession = { userId: target.id, deviceId: target.deviceId };
    return Response.json({ userId: target.id, deviceId: target.deviceId, approved: true });
  }

  function loginOptions(init?: RequestInit) {
    const body = init?.body ? jsonBody(init) : {};
    const expected =
      typeof body.expectedUserId === "string" ? findById(body.expectedUserId) : undefined;
    const target = expected ?? pendingLoginAccount;
    return Response.json({
      challenge: "login-ch",
      rp: { name: "Veylo" },
      user: { id: "u", name: "u", displayName: "u" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      deviceId: target?.deviceId ?? crypto.randomUUID(),
    });
  }

  function loginVerify(init?: RequestInit) {
    const body = jsonBody(init);
    const credId = v.parse(v.object({ id: v.string() }), body.response).id;
    const target = requireValue(Object.values(accounts).find((entry) => entry.credId === credId));
    activeSession = { userId: target.id, deviceId: target.deviceId };
    return Response.json({
      userId: target.id,
      deviceId: target.deviceId,
      approved: true,
      hasGrant: true,
    });
  }

  function handleSyncRoute(path: string, active: CloudAccountSpec | undefined, init?: RequestInit) {
    if (path === "/api/sync" && init?.method === "POST" && active) {
      const m = v.parse(mutationSchema, jsonBody(init));
      const event: SyncEvent = {
        item: m.item,
        mutationId: m.id,
        cursor: active.events.length + 1,
        version: m.baseVersion + 1,
      };
      active.events.push(event);
      return Response.json(event);
    }
    if (path.startsWith("/api/sync?") && active) return syncPullResponse(path, active.events);
    return Response.json({ ok: true });
  }

  function meResponse(active: CloudAccountSpec | undefined) {
    return active && activeSession
      ? Response.json({
          userId: active.id,
          deviceId: activeSession.deviceId,
          approved: true,
          hasGrant: true,
        })
      : Response.json({ error: "AUTH_REQUIRED" }, { status: 401 });
  }

  const exactRoutes = new Map<
    string,
    (active: CloudAccountSpec | undefined, init?: RequestInit) => Response
  >([
    ["/api/me", (active) => meResponse(active)],
    [
      "/api/logout",
      () => {
        activeSession = null;
        return Response.json({ ok: true });
      },
    ],
    ["/api/auth/register/options", (_, init) => registerOptions(init)],
    ["/api/auth/register/verify", (_, init) => registerVerify(init)],
    ["/api/auth/login/options", (_, init) => loginOptions(init)],
    ["/api/auth/login/verify", (_, init) => loginVerify(init)],
    [
      "/api/keys",
      (active) =>
        Response.json({ bundle: requireValue(active?.bundle), version: active?.version ?? 1 }),
    ],
    ["/api/workspaces", () => Response.json([])],
  ]);

  function handleRequest(path: string, init?: RequestInit) {
    const active = activeSession ? findById(activeSession.userId) : undefined;
    const exact = exactRoutes.get(path);
    if (exact) return exact(active, init);
    if (path.startsWith("/api/attachments")) {
      return init?.method === "POST"
        ? Response.json({ ok: true })
        : Response.json({ error: "NOT_FOUND" }, { status: 404 });
    }
    if (path.startsWith("/api/sync")) return handleSyncRoute(path, active, init);
    return Response.json({ ok: true });
  }

  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
    handleRequest(requestPath(input), init),
  );

  vi.stubGlobal("fetch", fetch);
  return {
    fetch,
    setNextLoginTarget: (account: CloudAccountSpec) => {
      pendingLoginAccount = account;
    },
    getActiveUserId: () => activeSession?.userId ?? null,
    clearServerSession: () => {
      activeSession = null;
    },
  };
}

beforeEach(async () => {
  localStorage.clear();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset();
  passkey.registration.mockReset();
  passkey.authentication.mockReset();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await lockVault().catch(() => {});
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset();
  localStorage.clear();
});

it("isolates Account A and B storage while preserving device, pins, outbox, attachments, history, and delta cursor across logout", async () => {
  const accountA: CloudAccountSpec = {
    id: "",
    deviceId: crypto.randomUUID(),
    credId: "cred-a",
    credByte: 11,
    version: 1,
    events: [],
  };
  const accountB: CloudAccountSpec = {
    id: "",
    deviceId: crypto.randomUUID(),
    credId: "cred-b",
    credByte: 22,
    version: 1,
    events: [],
  };
  const server = createMultiAccountServer({ a: accountA, b: accountB });

  // 1. Register Account A, create & sync note, add attachment & second revision, then queue offline edit + peer trust pin.
  passkey.registration.mockResolvedValueOnce({ id: "cred-a", clientExtensionResults: {} });
  passkey.authentication.mockResolvedValueOnce(prf("cred-a", 11));
  const recA = generateRecoveryKey();
  await createSyncedVault(recA);
  const storeA = requireValue(activeStore());
  expect(storeA.name).toBe(accountDbName(accountA.id));
  const itemA = { ...createItem(), title: "Account A Secret Note" };
  await save(itemA);
  await uploadAttachment(new File(["attachment-a"], "a.bin"), itemA);
  await syncNow();
  await updatePage(itemA.id, { title: "Account A Revision 2" });
  const cursorAfterSyncA = (await storeA.meta.get("cursor"))?.value;
  expect(cursorAfterSyncA).toBe(2);

  const peerPairA = await generateDeviceKeyPair(crypto.randomUUID());
  await saveDevicePin(storeA, accountA.id, devicePin(peerPairA));
  const identityA = requireValue(await loadDeviceIdentity(storeA));

  // Add an offline unpushed edit for A before logout
  const onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await updatePage(itemA.id, { title: "Account A Offline Draft" });
  expect(await storeA.queue.count()).toBe(1);
  onlineSpy.mockReturnValue(true);

  await logout();
  expect(useVault.getState()).toMatchObject({
    phase: "setup",
    bundle: undefined,
    session: null,
    accountId: undefined,
    items: [],
    pendingLogout: false,
  });
  expect(activeStore()).toBeNull();
  expect(readAccountRegistry().activeAccountId).toBeNull();
  expect(readAccountRegistry().pendingLogoutAccountId).toBeNull();
  expect(await accountStoreExists(accountA.id)).toBe(true);

  // 2. Register Account B in the same browser profile.
  passkey.registration.mockResolvedValueOnce({ id: "cred-b", clientExtensionResults: {} });
  passkey.authentication.mockResolvedValueOnce(prf("cred-b", 22));
  const recB = generateRecoveryKey();
  await createSyncedVault(recB);
  const storeB = requireValue(activeStore());
  expect(storeB.name).toBe(accountDbName(accountB.id));
  expect(accountB.id).not.toBe(accountA.id);
  expect(useVault.getState().items.some((entry) => entry.title.includes("Account A"))).toBe(false);
  expect((await loadDeviceTrust(storeB, accountB.id)).pins).toEqual([]);
  expect(await storeB.attachments.count()).toBe(0);
  expect(await storeB.revisions.count()).toBe(1);
  expect(useVault.getState().items.map((entry) => entry.title)).toEqual(["使い方"]);

  const itemB = { ...createItem(), title: "Account B Private Note" };
  await save(itemB);
  await syncNow();

  // Logout B
  await logout();
  expect(useVault.getState()).toMatchObject({
    phase: "setup",
    session: null,
    accountId: undefined,
  });

  // 3. Log back into A: reuses device identity, trust pins, outbox, attachments, history, and delta cursor!
  server.setNextLoginTarget(accountA);
  passkey.authentication.mockResolvedValueOnce(prf("cred-a", 11, accountA.id));
  server.fetch.mockClear();
  await connect("login");

  const reopenedStoreA = requireValue(activeStore());
  expect(reopenedStoreA.name).toBe(accountDbName(accountA.id));
  expect(useVault.getState()).toMatchObject({
    phase: "open",
    accountId: accountA.id,
    deviceFingerprint: identityA.fingerprint,
  });
  const reopenedItemA = useVault.getState().items.find((entry) => entry.id === itemA.id);
  expect(reopenedItemA?.title).toBe("Account A Offline Draft");
  expect((await history(itemA.id)).items.length).toBeGreaterThanOrEqual(2);
  expect((await loadDeviceTrust(reopenedStoreA, accountA.id)).pins).toEqual([devicePin(peerPairA)]);
  expect(await reopenedStoreA.attachments.count()).toBe(1);
  // Outbox preserved & flushed during connect("login") -> syncInBackground, using incremental cursor (no cursor=0 full pull)!
  await expect
    .poll(() =>
      server.fetch.mock.calls
        .map(([input]) => requestPath(input))
        .filter((path) => path.startsWith("/api/sync?")),
    )
    .toContain(`/api/sync?cursor=${String(cursorAfterSyncA)}`);
  const syncPullPaths = server.fetch.mock.calls
    .map(([input]) => requestPath(input))
    .filter((path) => path.startsWith("/api/sync?"));
  expect(syncPullPaths.some((path) => path === "/api/sync?cursor=0")).toBe(false);

  // Cleanly confirm stored DBs for A and B remain separate and contain no plaintext
  const dumpStoreA = createAccountStore(accountA.id);
  const dumpStoreB = createAccountStore(accountB.id);
  expect(JSON.stringify(await dumpStoreA.items.toArray())).not.toContain("Account A");
  expect(JSON.stringify(await dumpStoreB.items.toArray())).not.toContain("Account B");
  dumpStoreA.close();
  dumpStoreB.close();
});

it("flushes offline edits before logout and aborts logout if persisting edits fails", async () => {
  const authenticator = new VirtualPasskeyAuthenticator();
  passkey.registration.mockImplementationOnce(authenticator.registerInput);
  passkey.authentication.mockImplementationOnce(authenticator.authenticateInput);
  const recovery = generateRecoveryKey();
  await createLocalVault(recovery);
  const item = { ...createItem(), title: "Persisted On Logout" };
  await save(item);

  // 1. Failing save aborts logout without clearing memory or calling /api/logout
  const store = requireValue(activeStore());
  vi.spyOn(store, "save").mockRejectedValueOnce(new Error("disk full"));
  const fetchSpy = vi.fn(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetchSpy);
  await updatePage(item.id, { title: "Unsaved Draft" }).catch(() => {});
  useVault.setState({ saveFailed: true });
  await expect(logout()).rejects.toThrow("保存できていない変更");
  expect(useVault.getState().phase).toBe("open");
  expect(fetchSpy).not.toHaveBeenCalled();

  // 2. Retrying save then logging out persists the edit and clears memory
  vi.restoreAllMocks();
  await save({ ...item, title: "Flushed Before Logout" });
  useVault.setState({ saveFailed: false });
  await logout();
  expect(useVault.getState()).toMatchObject({ phase: "setup", items: [], selected: null });
  await openLocalAccount();
  await openVault(recovery);
  expect(useVault.getState().items.some((entry) => entry.title === "Flushed Before Logout")).toBe(
    true,
  );
});

it("persists pendingLogout across offline failure and reload, then finishes when back online", async () => {
  const account: CloudAccountSpec = {
    id: "",
    deviceId: crypto.randomUUID(),
    credId: "cred-offline-logout",
    credByte: 33,
    version: 1,
    events: [],
  };
  const server = createMultiAccountServer({ a: account });
  passkey.registration.mockResolvedValueOnce({
    id: "cred-offline-logout",
    clientExtensionResults: {},
  });
  passkey.authentication.mockResolvedValueOnce(prf("cred-offline-logout", 33));
  await createSyncedVault(generateRecoveryKey());

  // Attempt logout while offline -> fails server call, sets pendingLogout, wipes session & keys
  const onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await expect(logout()).rejects.toThrow("オンラインに戻ってから");
  expect(readAccountRegistry().pendingLogoutAccountId).toBe(account.id);
  expect(useVault.getState()).toMatchObject({
    phase: "locked",
    pendingLogout: true,
    session: null,
    items: [],
  });
  expect(server.getActiveUserId()).toBe(account.id);

  // Simulated reload while still offline stays in pending-logout state and does NOT restore old session
  closeAccountStore();
  useVault.reset();
  await initialize();
  expect(useVault.getState()).toMatchObject({
    phase: "locked",
    pendingLogout: true,
    session: null,
  });

  // Back online + initialize() completes server logout and transitions to setup gate
  onlineSpy.mockReturnValue(true);
  await initialize();
  expect(readAccountRegistry().pendingLogoutAccountId).toBeNull();
  expect(readAccountRegistry().activeAccountId).toBeNull();
  expect(server.getActiveUserId()).toBeNull();
  expect(useVault.getState()).toMatchObject({
    phase: "setup",
    pendingLogout: false,
    session: null,
    accountId: undefined,
  });
});

it("handles explicit deleteLocalData, local-only account switching, and backup restore from setup", async () => {
  const authenticator = new VirtualPasskeyAuthenticator();
  passkey.registration.mockImplementation(authenticator.registerInput);
  passkey.authentication.mockImplementation(authenticator.authenticateInput);
  // Create a local-only vault A with data and verify closeLocalAccount / openLocalAccount
  const recLocal = generateRecoveryKey();
  await createLocalVault(recLocal);
  const localId = requireValue(useVault.getState().accountId);
  const localItem = { ...createItem(), title: "Local Vault Secret" };
  await save(localItem);
  const { text: localBackup } = await backup(recLocal);

  await closeLocalAccount();
  expect(useVault.getState()).toMatchObject({
    phase: "setup",
    hasLocalVault: true,
    items: [],
    accountId: undefined,
  });
  expect(readAccountRegistry().activeAccountId).toBeNull();

  // Reopen local-only account from setup gate via Passkey
  await openLocalAccount();
  await unlockWithPasskey();
  expect(useVault.getState().items.some((entry) => entry.title === "Local Vault Secret")).toBe(
    true,
  );

  // Create a second local-only vault B so deleting A leaves B intact
  await closeLocalAccount();
  await createLocalVault(generateRecoveryKey());
  const localBId = requireValue(useVault.getState().accountId);
  expect(localBId).not.toBe(localId);

  // Delete B explicitly via deleteLocalData()
  await deleteLocalData();
  expect(await accountStoreExists(localBId)).toBe(false);
  expect(await accountStoreExists(localId)).toBe(true);
  expect(readAccountRegistry().accounts.map((entry) => entry.id)).toEqual([localId]);
  expect(useVault.getState()).toMatchObject({ phase: "setup", hasLocalVault: true, items: [] });

  // Delete A as well, verify restore() from "setup" gate works on an empty browser state
  await openLocalAccount(localId);
  await deleteLocalData();
  expect(await accountStoreExists(localId)).toBe(false);
  expect(useVault.getState().hasLocalVault).toBe(false);

  await restore(localBackup, recLocal);
  expect(useVault.getState()).toMatchObject({
    phase: "open",
    accountId: localId,
    hasLocalVault: true,
  });
  expect(useVault.getState().items.some((entry) => entry.title === "Local Vault Secret")).toBe(
    true,
  );
});

it("coordinates logout/delete-local across BroadcastChannel tabs and ignores delayed stale-account responses", async () => {
  const authenticator = new VirtualPasskeyAuthenticator();
  passkey.registration.mockImplementation(authenticator.registerInput);
  passkey.authentication.mockImplementation(authenticator.authenticateInput);
  const recovery = generateRecoveryKey();
  await createLocalVault(recovery);
  const accA = requireValue(useVault.getState().accountId);
  const channel = new BroadcastChannel("veylo-vault");
  const tellPeer = channel.postMessage.bind(channel);

  try {
    // Peer tab signals logout-start for matching account -> locks open tab
    tellPeer({ type: "logout-start", accountId: accA });
    await vi.waitFor(() =>
      expect(useVault.getState()).toMatchObject({ phase: "locked", pendingLogout: true }),
    );
    expect(() => pageDocument("missing")).toThrow();

    // Non-matching accountId event is ignored
    await openVault(recovery);
    tellPeer({ type: "logout", accountId: crypto.randomUUID() });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(useVault.getState().phase).toBe("open");

    // Matching logout event clears store & returns to setup
    tellPeer({ type: "logout", accountId: accA });
    await vi.waitFor(() =>
      expect(useVault.getState()).toMatchObject({ phase: "setup", accountId: undefined }),
    );

    // Delayed /api/me response arriving after account switch does NOT clobber Account B!
    const delayed = Promise.withResolvers<Response>();
    const accB = crypto.randomUUID();
    let stage: "slow-a" | "b" = "slow-a";
    const fetchMock = createDelayedMeFetch(() => stage, delayed.promise, accB);
    vi.stubGlobal("fetch", fetchMock);

    const slowInit = initialize();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    stage = "b";
    await openAccountStore(accB);
    registerAccount(accB, "cloud", true);
    setPendingLogout(null);
    useVault.setState({ accountId: accB });
    delayed.resolve(Response.json({ userId: accA, deviceId: crypto.randomUUID(), approved: true }));
    await slowInit;
    expect(useVault.getState().accountId).toBe(accB);
    expect(activeStore()?.accountId).toBe(accB);
  } finally {
    channel.close();
  }
});

function createDelayedMeFetch(
  getStage: () => "slow-a" | "b",
  delayedPromise: Promise<Response>,
  accB: string,
) {
  return vi.fn(async (input: string | URL | Request) => {
    const path = requestPath(input);
    if (path === "/api/me") {
      if (getStage() === "slow-a") return delayedPromise;
      return Response.json({ userId: accB, deviceId: crypto.randomUUID(), approved: true });
    }
    return Response.json({ ok: true });
  });
}
