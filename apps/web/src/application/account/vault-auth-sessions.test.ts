import * as v from "valibot";
import { expect, it, vi } from "vite-plus/test";
import { testSession } from "../../../../../tests/fixtures/session";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("@/application/account/passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import { withSessionChange } from "@/application/account/passkeys.client";
import {
  currentDb,
  registerFixtureHooks,
  passkey,
  initial,
} from "@/application/account/vault-auth.fixture";
import { subscribeDeviceConnection } from "@/application/lifecycle/device-connection.client";
import {
  connect,
  connectKeys,
  checkApproval,
  disconnect,
  initialize,
  inviteToWorkspace,
  lockVault,
  logout,
  openAccountStore,
  pollSync,
  report,
  save,
  syncInBackground,
  syncNow,
  unlockWithPasskey,
  useVault,
  watchDevices,
} from "@/application/vault.client";
import { ApiError } from "@veylo/api-client";
import { createItem } from "@veylo/core";
import {
  addPasskeyWrapWithAccessKey,
  derivePasskeyKey,
  generateDeviceKeyPair,
  generateRecoveryKey,
  newWorkspace,
  setupSyncedVault,
  wrapVaultAccessKeyForDevice,
} from "@veylo/crypto";
import { type KeyBundle, type Session, type SyncEvent, mutationSchema } from "@veylo/shared";
import { syncPullResponse } from "../../../../../tests/fixtures/encrypted";
import { jsonBody, routeFetch } from "../../../../../tests/fixtures/http";
registerFixtureHooks();

const authOpts = {
  challenge: "challenge",
  rp: { name: "Veylo" },
  user: { id: "user", name: "user", displayName: "user" },
  pubKeyCredParams: [{ type: "public-key", alg: -7 }],
  deviceId: crypto.randomUUID(),
};

const expired = () => Response.json({ error: "SESSION_EXPIRED" }, { status: 401 });

function baseSyncRoutes(bundle: KeyBundle = initial.bundle) {
  return {
    "/api/keys": () => Response.json({ bundle, version: 1 }),
    "/api/workspaces": () => Response.json([]),
  };
}

function pushSyncEvent(events: SyncEvent[]) {
  return (_path: string, init?: RequestInit) => {
    const mutation = v.parse(mutationSchema, jsonBody(init));
    const event = { mutationId: mutation.id, item: mutation.item, version: 1, cursor: 1 };
    events.push(event);
    return Response.json(event);
  };
}

function createTimeoutSyncFetch(events: SyncEvent[]) {
  return routeFetch({ ...baseSyncRoutes(), "POST /api/sync": pushSyncEvent(events) }, (path) =>
    syncPullResponse(path, events),
  ).mockImplementationOnce(
    (_path, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      }),
  );
}

function createApprovedInitFetch() {
  return routeFetch(
    {
      ...baseSyncRoutes(),
      "/api/me": () =>
        Response.json({
          approved: true,
          userId: initial.bundle.id,
          deviceId: crypto.randomUUID(),
        }),
    },
    (path) => syncPullResponse(path, []),
  );
}

function createChallengeRecorder(prfRaw: Uint8Array, challenges: string[]) {
  return async (input: { optionsJSON?: { challenge?: string } }) => {
    if (input.optionsJSON?.challenge) challenges.push(input.optionsJSON.challenge);
    return {
      id: "cred-1",
      clientExtensionResults: { prf: { results: { first: prfRaw.slice().buffer } } },
    };
  };
}

function createSessionProbeSyncFetch(
  probe: () => Response | Promise<Response>,
  events: SyncEvent[],
  isVerified: () => boolean,
) {
  const requireVerified =
    (handler: (path: string, init?: RequestInit) => Response) =>
    (path: string, init?: RequestInit) => {
      if (!isVerified()) throw new Error("sync resumed before session verification");
      return handler(path, init);
    };
  return routeFetch(
    {
      "/api/me": () => probe(),
      "/api/keys": requireVerified(() => Response.json({ bundle: initial.bundle, version: 1 })),
      "/api/workspaces": requireVerified(() => Response.json([])),
      "POST /api/sync": requireVerified(pushSyncEvent(events)),
    },
    requireVerified((path) => syncPullResponse(path, events)),
  ).mockResolvedValueOnce(expired());
}

function requestMethod(init?: RequestInit) {
  return init?.method ?? "GET";
}

it.for([
  { ifIdle: true, expectedPulls: 1 },
  { ifIdle: false, expectedPulls: 2 },
])(
  "only queues another pull for an explicit trigger (ifIdle=$ifIdle)",
  async ({ ifIdle, expectedPulls }) => {
    useVault.setState({ session: testSession() });
    const pending = Promise.withResolvers<Response>();
    const pull = vi.fn(() =>
      Promise.resolve(Response.json({ events: [], cursor: 0, more: false })),
    );
    pull.mockReturnValueOnce(pending.promise);
    vi.stubGlobal("fetch", routeFetch(baseSyncRoutes(), pull));
    const syncing = syncNow();
    try {
      await vi.waitFor(() => expect(pull).toHaveBeenCalledTimes(1));
      syncInBackground({ ifIdle });
    } finally {
      pending.resolve(Response.json({ events: [], cursor: 0, more: false }));
      await syncing;
    }
    expect(pull).toHaveBeenCalledTimes(expectedPulls);
  },
);
it("allows retry after synchronization times out without losing local data", async () => {
  await save(createItem());
  useVault.setState({ session: testSession() });
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const events: SyncEvent[] = [];
  const fetch = createTimeoutSyncFetch(events);
  vi.stubGlobal("fetch", fetch);
  const syncing = syncNow();
  const failure = expect(syncing).rejects.toMatchObject({ name: "TimeoutError" });
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  deadline.abort(new DOMException("request timed out", "TimeoutError"));
  await failure;
  expect(useVault.getState()).toMatchObject({
    session: { approved: true },
    syncStatus: "同期を再試行します",
  });
  expect(await currentDb().queue.count()).toBe(1);
  await syncNow();
  expect(useVault.getState().syncStatus).toBe("同期済み");
  expect(await currentDb().queue.count()).toBe(0);
  expect(await currentDb().items.count()).toBe(1);
  expect(await currentDb().bundle()).toStrictEqual(initial.bundle);
});
it("allows logout after synchronization times out without losing local data", async () => {
  await save(createItem());
  useVault.setState({ session: testSession() });
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const events: SyncEvent[] = [];
  const fetch = createTimeoutSyncFetch(events);
  vi.stubGlobal("fetch", fetch);
  const syncing = syncNow();
  const failure = expect(syncing).rejects.toMatchObject({ name: "TimeoutError" });
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  const disconnecting = disconnect();
  deadline.abort(new DOMException("request timed out", "TimeoutError"));
  await failure;
  await disconnecting;
  expect(fetch.mock.calls.at(-1)?.[0]).toBe("/api/logout");
  expect(useVault.getState().session).toBeNull();
  expect(await currentDb().queue.count()).toBe(1);
  expect(await currentDb().items.count()).toBe(1);
  expect(await currentDb().bundle()).toStrictEqual(initial.bundle);
});
it("reauthenticates before ending all cloud sessions and retains local keys", async () => {
  useVault.setState({ session: testSession() });
  const fetch = vi.fn(async (_path: string) => Response.json(authOpts));
  vi.stubGlobal("fetch", fetch);
  await disconnect(true);
  expect(fetch.mock.calls.map(([path]) => path)).toStrictEqual([
    "/api/auth/reauth/options",
    "/api/auth/reauth/verify",
    "/api/sessions/revoke",
  ]);
  expect(useVault.getState()).toMatchObject({ session: null, phase: "open" });
  expect(await currentDb().bundle()).toStrictEqual(initial.bundle);
});
it("keeps the current session when ending all sessions is cancelled", async () => {
  useVault.setState({ session: testSession() });
  passkey.authentication.mockRejectedValueOnce(new DOMException("cancelled", "NotAllowedError"));
  const fetch = vi.fn().mockResolvedValue(Response.json(authOpts));
  vi.stubGlobal("fetch", fetch);
  await expect(disconnect(true)).rejects.toMatchObject({ name: "NotAllowedError" });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(useVault.getState()).toMatchObject({ session: { approved: true } });
});
it("clears stale login state only after confirming the current cookie expired", async () => {
  useVault.setState({ session: testSession(false) });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => expired()),
  );
  report(new ApiError(401, { error: "SESSION_EXPIRED" }));
  await vi.waitFor(() => expect(useVault.getState().session).toBeNull());
});
it("checks the entire session, handles approval changes and keeps cached data on expiry", async () => {
  const pending = testSession(false);
  useVault.setState({ session: pending });
  const fetch = routeFetch(
    { ...baseSyncRoutes(), "/api/me": () => Response.json({ ...pending, approved: true }) },
    (path) => syncPullResponse(path, []),
  ).mockResolvedValueOnce(Response.json(pending));
  vi.stubGlobal("fetch", fetch);
  expect(await checkApproval()).toBe(false);
  expect(useVault.getState().session).toBe(pending);
  expect(await checkApproval()).toBe(true);
  expect(useVault.getState().session).toStrictEqual({ ...pending, approved: true });
  fetch.mockResolvedValueOnce(Response.json({ error: "SESSION_EXPIRED" }, { status: 401 }));
  expect(await checkApproval()).toBe(false);
  expect(useVault.getState().session).toBeNull();
  expect(await currentDb().bundle()).toStrictEqual(initial.bundle);
});
it("discards a key response that arrives after the session ended", async () => {
  const session = testSession();
  useVault.setState({ session });
  const response = Promise.withResolvers<Response>();
  const fetch = vi.fn().mockReturnValueOnce(response.promise).mockResolvedValueOnce(expired());
  vi.stubGlobal("fetch", fetch);
  const keys = connectKeys();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  report(new ApiError(401, { error: "SESSION_EXPIRED" }));
  await vi.waitFor(() => expect(useVault.getState().session).toBeNull());
  response.resolve(Response.json({ bundle: initial.bundle, version: 5 }));
  await keys;
  expect(await currentDb().meta.get("keyVersion")).toBeUndefined();
  expect(useVault.getState().session).toBeNull();
});
it.for([new TypeError("network unavailable"), new DOMException("timeout", "TimeoutError")])(
  "retries cloud initialization after %s without an online or visibility event",
  async (error) => {
    const fetch = createApprovedInitFetch();
    vi.stubGlobal("fetch", fetch.mockRejectedValueOnce(error));
    await initialize();
    expect(useVault.getState().session).toBeNull();
    pollSync();
    await expect.poll(() => useVault.getState().syncStatus).toBe("同期済み");
    expect(useVault.getState()).toMatchObject({ session: { approved: true } });
    expect(fetch.mock.calls.filter(([path]) => path === "/api/me")).toHaveLength(2);
  },
);
it("waits for stale initialization to finish before starting a new login", async () => {
  let expire!: (response: Response) => void;
  const fetch = routeFetch(
    {
      "/api/me": () =>
        new Promise<Response>((resolve) => {
          expire = resolve;
        }),
      "/api/auth/login/options": () => Response.json(authOpts),
      "/api/auth/login/verify": () =>
        Response.json({
          userId: initial.bundle.id,
          approved: false,
          deviceId: crypto.randomUUID(),
        }),
    },
    (path) => {
      throw new Error(`Unexpected request: ${path}`);
    },
  );
  vi.stubGlobal("fetch", fetch);
  const starting = initialize();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  const login = connect("login");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(passkey.authentication).not.toHaveBeenCalled();
  expire(Response.json({ error: "SESSION_EXPIRED" }, { status: 401 }));
  await Promise.all([starting, login]);
  expect(useVault.getState()).toMatchObject({ session: { approved: false }, error: "" });
});
it("logs out a mismatched bundle account without binding or replacing local keys", async () => {
  useVault.setState({ session: testSession() });
  const foreign = crypto.randomUUID();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json(authOpts))
    .mockResolvedValueOnce(
      Response.json({
        userId: foreign,
        approved: true,
        deviceId: crypto.randomUUID(),
      }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  await expect(connect("login")).rejects.toThrow("別のアカウント");
  expect(fetch.mock.calls.at(-1)?.[0]).toBe("/api/logout");
  expect(await currentDb().bundle()).toStrictEqual(initial.bundle);
  expect((await currentDb().meta.get("userId"))?.value).toBeUndefined();
  expect(useVault.getState().session).toBeNull();
});
it("logs out a mismatched bound-user account without binding or replacing local keys", async () => {
  useVault.setState({ session: testSession() });
  const foreign = crypto.randomUUID();
  await currentDb().meta.put({ key: "userId", value: foreign });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json(authOpts))
    .mockResolvedValueOnce(
      Response.json({
        userId: initial.bundle.id,
        approved: true,
        deviceId: crypto.randomUUID(),
      }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  await expect(connect("login")).rejects.toThrow("別のアカウント");
  expect(fetch.mock.calls.at(-1)?.[0]).toBe("/api/logout");
  expect(await currentDb().bundle()).toStrictEqual(initial.bundle);
  expect((await currentDb().meta.get("userId"))?.value).toBe(foreign);
  expect(useVault.getState().session).toBeNull();
});
it("propagates a cancelled passkey ceremony without creating a cloud session", async () => {
  const cancellation = new DOMException("cancelled", "NotAllowedError");
  passkey.authentication.mockRejectedValueOnce(cancellation);
  const fetch = vi.fn().mockResolvedValue(Response.json(authOpts));
  vi.stubGlobal("fetch", fetch);
  await expect(connect("login")).rejects.toBe(cancellation);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(useVault.getState().session).toBeNull();
});

async function seedPasskeyVault(mode: "prf" | "grant") {
  const recovery = generateRecoveryKey();
  const created = await setupSyncedVault(recovery);
  const deviceId = crypto.randomUUID();
  const pair = await generateDeviceKeyPair(deviceId);
  const prfRaw = crypto.getRandomValues(new Uint8Array(32));
  const prfKey = await derivePasskeyKey(prfRaw, "cred-1");
  const bundle =
    mode === "prf"
      ? await addPasskeyWrapWithAccessKey(
          created.bundle,
          created.vakBytes,
          { id: "cred-1", key: prfKey },
          created.keys,
        )
      : created.bundle;
  const grant = await wrapVaultAccessKeyForDevice({
    vakBytes: created.vakBytes,
    userId: bundle.id,
    approverDeviceId: deviceId,
    approverSignKey: pair.signPrivateKey,
    approverSignPublicKey: pair.signPublicKey,
    targetDeviceId: deviceId,
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
    accessKeyVersion: 1,
  });
  created.vakBytes.fill(0);
  created.keys.clear();
  await lockVault();
  const store = await openAccountStore(bundle.id);
  await store.meta.put({ key: "bundle", value: bundle });
  await store.meta.put({ key: "userId", value: bundle.id });
  await store.meta.put({ key: "deviceIdentity", value: pair });
  useVault.setState({
    bundle,
    phase: "locked",
    accountId: bundle.id,
    session: {
      userId: bundle.id,
      deviceId,
      approved: true,
      deviceKeyEnrolled: true,
      hasGrant: true,
      hasRecoveryKey: true,
      keyFingerprint: pair.fingerprint,
    },
  });
  return { bundle, deviceId, pair, prfRaw, grant };
}

it.for([
  {
    mode: "prf" as const,
    assertion: (prfRaw: Uint8Array) => ({
      id: "cred-1",
      clientExtensionResults: { prf: { results: { first: prfRaw.buffer } } },
    }),
  },
  {
    mode: "grant" as const,
    assertion: () => ({ id: "cred-1", clientExtensionResults: {} }),
  },
])(
  "unlocks a locked passkey vault via reauth ($mode) without starting a new login session",
  async ({ mode, assertion }) => {
    const { bundle, deviceId, pair, prfRaw, grant } = await seedPasskeyVault(mode);
    passkey.authentication.mockResolvedValueOnce(assertion(prfRaw));
    const fetch = routeFetch(
      {
        ...baseSyncRoutes(bundle),
        "/api/auth/reauth/options": () => Response.json({ ...authOpts, deviceId }),
        "/api/auth/reauth/verify": () => Response.json({ ok: true }),
        "/api/devices/grant/options": () =>
          Response.json({ challenge: "grant-challenge", deviceId }),
        "/api/devices/grant/claim": () =>
          Response.json({
            grant,
            approverSignPublicKey: pair.signPublicKey,
            targetSignPublicKey: pair.signPublicKey,
            targetEncryptPublicKey: pair.encryptPublicKey,
            recoveryPublicKey: null,
          }),
      },
      (path) => syncPullResponse(path, []),
    );
    vi.stubGlobal("fetch", fetch);
    await unlockWithPasskey();
    await expect.poll(() => useVault.getState().syncStatus).toBe("同期済み");
    expect(useVault.getState().phase).toBe("open");
    const paths = fetch.mock.calls.map(([path]) => path);
    expect(paths).toContain("/api/auth/reauth/options");
    expect(paths).toContain("/api/auth/reauth/verify");
    expect(paths).not.toContain("/api/auth/login/options");
    expect(paths).not.toContain("/api/auth/login/verify");
  },
);

it("clears stale session state when unlockWithPasskey discovers an expired server session", async () => {
  await seedPasskeyVault("prf");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ error: "SESSION_EXPIRED" }, { status: 401 })),
  );
  await expect(unlockWithPasskey()).rejects.toMatchObject({ status: 401 });
  expect(useVault.getState().session).toBeNull();
  expect(useVault.getState().phase).toBe("locked");
});

it("retries cloud initialization after a transient non-401 error on pollSync", async () => {
  const fetch = createApprovedInitFetch().mockResolvedValueOnce(
    Response.json({ error: "REQUEST_FAILED" }, { status: 503 }),
  );
  vi.stubGlobal("fetch", fetch);
  await initialize();
  expect(useVault.getState().session).toBeNull();
  pollSync();
  await expect.poll(() => useVault.getState().syncStatus).toBe("同期済み");
  expect(useVault.getState().session?.approved).toBe(true);
});

it("distinguishes valid pending sessions from rejected or expired sessions in checkApproval", async () => {
  const pending = testSession(false);
  useVault.setState({ session: pending, phase: "locked", approvalNotice: undefined });
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(pending))
    .mockResolvedValueOnce(Response.json({ error: "SESSION_EXPIRED" }, { status: 401 }));
  vi.stubGlobal("fetch", fetch);

  expect(await checkApproval()).toBe(false);
  expect(useVault.getState().session).toStrictEqual(pending);
  expect(useVault.getState().approvalNotice).toBeUndefined();

  expect(await checkApproval()).toBe(false);
  expect(useVault.getState().session).toBeNull();
  expect(useVault.getState().approvalNotice).toBe(
    "この端末の承認リクエストは拒否されたか、無効になりました。もう一度ログインしてください。",
  );
});

it("shows grant-aware unlock guidance when pending transitions to approved while locked", async () => {
  const synced = await setupSyncedVault(generateRecoveryKey());
  const pending = { ...testSession(false), userId: synced.bundle.id, hasGrant: false };
  await lockVault();
  const store = await openAccountStore(synced.bundle.id);
  await store.meta.put({ key: "bundle", value: synced.bundle });
  await store.meta.put({ key: "userId", value: synced.bundle.id });
  useVault.setState({
    bundle: synced.bundle,
    accountId: synced.bundle.id,
    phase: "locked",
    session: pending,
  });

  let hasGrant = false;
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        ...baseSyncRoutes(synced.bundle),
        "/api/me": () => Response.json({ ...pending, approved: true, hasGrant }),
      },
      (path) => syncPullResponse(path, []),
    ),
  );

  expect(await checkApproval()).toBe(true);
  expect(useVault.getState().approvalNotice).toContain("鍵共有がまだ保存されていないため");

  hasGrant = true;
  expect(await checkApproval()).toBe(true);
  expect(useVault.getState().approvalNotice).toBe(
    "この端末が承認されました。パスキーで再認証して保管庫を解除してください。",
  );
});

class MockDeviceWebSocket extends EventTarget {
  static OPEN = 1;
  static instances: MockDeviceWebSocket[] = [];
  readyState = 1;
  send = vi.fn();

  constructor(readonly url: URL) {
    super();
    MockDeviceWebSocket.instances.push(this);
  }

  emitFrame(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
  }

  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }
}

it("recovers from transient /api/me 503 after WS approval, handles APPROVED close only, and deduplicates", async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  MockDeviceWebSocket.instances = [];
  vi.stubGlobal("WebSocket", MockDeviceWebSocket);
  let stop1: (() => void) | undefined;
  let stop2: (() => void) | undefined;
  try {
    const pending = testSession(false);
    useVault.setState({ session: pending, phase: "locked" });
    const approvedMe = () => Response.json({ ...pending, approved: true, hasGrant: true });
    const me = vi
      .fn<() => Response>()
      .mockReturnValueOnce(Response.json({ error: "SERVER_BUSY" }, { status: 503 }))
      .mockImplementation(approvedMe);
    vi.stubGlobal(
      "fetch",
      routeFetch({ ...baseSyncRoutes(), "/api/me": me }, (path) => syncPullResponse(path, [])),
    );

    stop1 = watchDevices();
    const ws1 = MockDeviceWebSocket.instances[0];
    ws1.dispatchEvent(new Event("open"));
    ws1.emitFrame({ type: "approval", status: "approved" });
    ws1.close(1000, "APPROVED");
    await vi.waitFor(() => expect(me).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => {
      expect(useVault.getState().session?.approved).toBe(true);
      expect(useVault.getState().approvalNotice).toBe(
        "この端末が承認されました。パスキーで再認証して保管庫を解除してください。",
      );
    });
    // Flush microtasks so checkApprovalStatus().finally() clears runtime.approvalCheck
    // and DeviceSocket.finishPendingConfirmation() completes before Part 2.
    await Promise.resolve();
    await Promise.resolve();
    expect(me).toHaveBeenCalledTimes(2);
    stop1?.();
    stop1 = undefined;
    vi.useRealTimers();

    // APPROVED close alone without prior frame + concurrent checkApproval deduplicates /api/me
    me.mockClear();
    useVault.setState({ session: pending, phase: "locked", approvalNotice: undefined });
    stop2 = watchDevices();
    const ws2 = MockDeviceWebSocket.instances[1];
    ws2.dispatchEvent(new Event("open"));
    ws2.close(1000, "APPROVED");
    await expect(checkApproval()).resolves.toBe(true);
    expect(me).toHaveBeenCalledTimes(1);
    expect(useVault.getState().approvalNotice).toBe(
      "この端末が承認されました。パスキーで再認証して保管庫を解除してください。",
    );
    stop2?.();
    stop2 = undefined;
  } finally {
    stop1?.();
    stop2?.();
    vi.useRealTimers();
  }
});

it("locks the open vault on device revocation without any mounted screen", async () => {
  MockDeviceWebSocket.instances = [];
  vi.stubGlobal("WebSocket", MockDeviceWebSocket);
  await save(createItem());
  useVault.setState({ session: { ...testSession(), userId: initial.bundle.id } });
  const stop = subscribeDeviceConnection();
  try {
    const socket = MockDeviceWebSocket.instances[0];
    socket.dispatchEvent(new Event("open"));
    socket.emitFrame({ type: "status", role: "approved", status: "revoked" });
    await expect.poll(() => useVault.getState().approvalNotice).toBeTruthy();
    expect(useVault.getState()).toMatchObject({ phase: "locked", session: null, items: [] });
    expect(socket.readyState).toBe(3);
    expect(await currentDb().items.count()).toBe(1);
  } finally {
    stop();
  }
});

it.for([
  ["ACCOUNT_MISMATCH", /別のアカウントのパスキーが選択されました/],
  ["SESSION_CHANGED", /セッションの状態が変わりました/],
  ["PASSKEY_INVALID", /パスキーを確認できませんでした/],
] as const)(
  "maps reauth 400 %s to a clear Japanese error message and retries with a fresh challenge",
  async ([code, expectedMessage]) => {
    const { bundle, deviceId, prfRaw } = await seedPasskeyVault("prf");
    const challenges: string[] = [];
    passkey.authentication.mockImplementation(createChallengeRecorder(prfRaw, challenges));
    let attempt = 0;
    const verify = vi
      .fn<() => Response>()
      .mockReturnValueOnce(Response.json({ error: code }, { status: 400 }))
      .mockReturnValueOnce(Response.json({ ok: true }));
    const fetch = routeFetch(
      {
        ...baseSyncRoutes(bundle),
        "/api/auth/reauth/options": () => {
          attempt++;
          return Response.json({
            ...authOpts,
            challenge: `reauth-ch-${attempt}`,
            allowCredentials: [{ id: "cred-1", type: "public-key", transports: ["internal"] }],
            deviceId,
          });
        },
        "/api/auth/reauth/verify": verify,
      },
      (path) => syncPullResponse(path, []),
    );
    vi.stubGlobal("fetch", fetch);
    await unlockWithPasskey().then(
      () => expect.unreachable("Expected first reauth attempt to fail"),
      report,
    );
    expect(useVault.getState().error).toMatch(expectedMessage);
    expect(useVault.getState().phase).toBe("locked");

    await unlockWithPasskey();
    await expect.poll(() => useVault.getState().syncStatus).toBe("同期済み");
    expect(useVault.getState().phase).toBe("open");
    expect(challenges).toStrictEqual(["reauth-ch-1", "reauth-ch-2"]);
    expect(fetch.mock.calls.map(([path]) => path)).not.toContain("/api/devices/grant/options");
  },
);

it.for([
  {
    reason: "rotated",
    expectedError: "Session changed during sync",
    makeProbe: (session: Session, markVerified: () => void) =>
      vi.fn(() => {
        markVerified();
        return Response.json(session);
      }),
  },
  {
    reason: "offline",
    expectedError: "セッションを確認できませんでした。通信状況を確認して再試行してください",
    makeProbe: (session: Session, markVerified: () => void) =>
      vi
        .fn(() => {
          markVerified();
          return Response.json(session);
        })
        .mockImplementationOnce(() => {
          throw new TypeError("offline");
        }),
  },
  {
    reason: "503",
    expectedError: "セッションを確認できませんでした。通信状況を確認して再試行してください",
    makeProbe: (session: Session, markVerified: () => void) =>
      vi
        .fn(() => {
          markVerified();
          return Response.json(session);
        })
        .mockReturnValueOnce(new Response(null, { status: 503 })),
  },
])(
  "retains encrypted edits across a $reason session and retries in the same account",
  async ({ makeProbe, expectedError }) => {
    await save(createItem());
    const session = testSession();
    useVault.setState({ session });
    const queued = await currentDb().queue.toArray();
    expect(queued).toHaveLength(1);
    const events: SyncEvent[] = [];
    let verified = false;
    const probe = makeProbe(session, () => {
      verified = true;
    });
    vi.stubGlobal(
      "fetch",
      createSessionProbeSyncFetch(probe, events, () => verified),
    );
    await expect(syncNow()).rejects.toThrow(expectedError);
    expect(useVault.getState()).toMatchObject({ phase: "open", session });
    expect(await currentDb().queue.toArray()).toStrictEqual(queued);
    await syncNow();
    expect(events).toHaveLength(1);
    expect(await currentDb().queue.count()).toBe(0);
  },
);

it("retains encrypted edits across an expired session and retries after reattaching the same account", async () => {
  await save(createItem());
  const session = testSession();
  useVault.setState({ session });
  const queued = await currentDb().queue.toArray();
  expect(queued).toHaveLength(1);
  const events: SyncEvent[] = [];
  let verified = false;
  vi.stubGlobal(
    "fetch",
    createSessionProbeSyncFetch(expired, events, () => verified),
  );
  await expect(syncNow()).rejects.toThrow(expect.objectContaining({ code: "SESSION_EXPIRED" }));
  expect(useVault.getState()).toMatchObject({ phase: "open", session: null });
  expect(await currentDb().queue.toArray()).toStrictEqual(queued);
  verified = true;
  useVault.setState({ session });
  await syncNow();
  expect(events).toHaveLength(1);
  expect(await currentDb().queue.count()).toBe(0);
});

it("refuses to retry queued edits when the session probe detects a changed account", async () => {
  await save(createItem());
  const session = testSession();
  useVault.setState({ session });
  const queued = await currentDb().queue.toArray();
  expect(queued).toHaveLength(1);
  const events: SyncEvent[] = [];
  const probe = vi
    .fn(() => Response.json(testSession()))
    .mockReturnValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal(
    "fetch",
    createSessionProbeSyncFetch(probe, events, () => false),
  );
  await expect(syncNow()).rejects.toThrow(
    "セッションを確認できませんでした。通信状況を確認して再試行してください",
  );
  expect(useVault.getState()).toMatchObject({ phase: "open", session });
  expect(await currentDb().queue.toArray()).toStrictEqual(queued);
  await expect(syncNow()).rejects.toMatchObject({ status: 401 });
  expect(useVault.getState().session).toBeNull();
  expect(await currentDb().queue.toArray()).toStrictEqual(queued);
  expect(events).toHaveLength(0);
});

it("lets the session lock holder drain sync without accepting an old cookie or losing the outbox", async () => {
  await save(createItem());
  const queued = await currentDb().queue.toArray();
  const session = testSession();
  useVault.setState({ session });
  const fetch = vi.fn(async (_path: string) => expired());
  vi.stubGlobal("fetch", fetch);
  await withSessionChange(async () => {
    await expect(syncNow()).rejects.toBeInstanceOf(TypeError);
    await expect(syncNow()).rejects.toBeInstanceOf(TypeError);
    expect(useVault.getState().session).toBe(session);
    expect(fetch.mock.calls.map(([path]) => path)).toStrictEqual(["/api/keys"]);
  });
  await expect(syncNow()).rejects.toMatchObject({ status: 401 });
  expect(fetch.mock.calls.map(([path]) => path)).toStrictEqual(["/api/keys", "/api/me"]);
  expect(useVault.getState().session).toBeNull();
  expect(await currentDb().queue.toArray()).toStrictEqual(queued);
});

it("finishes logout when in-flight sync returns 401 during teardown", async () => {
  useVault.setState({ session: testSession() });
  const response = Promise.withResolvers<Response>();
  const fetch = routeFetch(
    { "/api/logout": () => Response.json({ ok: true }) },
    () => response.promise,
  );
  vi.stubGlobal("fetch", fetch);
  const syncing = expect(syncNow()).rejects.toMatchObject({ status: 401 });
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  const ending = logout();
  await expect.poll(() => useVault.getState().phase).toBe("locked");
  response.resolve(expired());
  await Promise.all([syncing, ending]);
  expect(useVault.getState()).toMatchObject({ phase: "setup", session: null });
  expect(fetch.mock.calls.map(([path]) => path)).toStrictEqual(["/api/keys", "/api/logout"]);
});

it("waits for cookie rotation after a delayed invitation 401 without replaying the POST", async () => {
  const session = testSession();
  const workspace = await newWorkspace(initial.bundle, initial.keys, "Team");
  useVault.setState({
    session,
    workspaces: [{ ...workspace, name: "Team" }],
    workspaceId: workspace.id,
  });
  const invitation = Promise.withResolvers<Response>();
  const me = vi.fn(() => expired());
  const fetch = routeFetch({ "/api/me": me }, () => invitation.promise);
  vi.stubGlobal("fetch", fetch);
  const pending = inviteToWorkspace().catch(report);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  await withSessionChange(async () => {
    invitation.resolve(expired());
    await pending;
    me.mockReturnValueOnce(Response.json(session));
  });
  await expect.poll(() => useVault.getState().error).toContain("操作を再試行");
  expect(useVault.getState().session).toBe(session);
  expect(fetch.mock.calls.map(([path, init]) => [path, requestMethod(init)])).toStrictEqual([
    [`/api/workspaces/${workspace.id}/invitations`, "POST"],
    ["/api/me", "GET"],
  ]);
});

it.for([
  {
    change: "account",
    mutate: (session: Session) => ({ ...session, userId: crypto.randomUUID() }),
  },
  {
    change: "device",
    mutate: (session: Session) => ({ ...session, deviceId: crypto.randomUUID() }),
  },
  { change: "approval", mutate: (session: Session) => ({ ...session, approved: false }) },
])(
  "ends the old cloud session when a 401 probe detects a change in $change",
  async ({ mutate }) => {
    const session = testSession();
    useVault.setState({ session });
    const current = mutate(session);
    vi.stubGlobal("fetch", async () => Response.json(current));
    report(new ApiError(401, { error: "SESSION_EXPIRED" }));
    await expect.poll(() => useVault.getState().session).toBeNull();
    expect(useVault.getState().phase).toBe("open");
  },
);

it.for([
  {
    reason: "rotated",
    settle: (response: ReturnType<typeof Promise.withResolvers<Response>>, session: Session) =>
      response.resolve(Response.json(session)),
  },
  {
    reason: "503",
    settle: (response: ReturnType<typeof Promise.withResolvers<Response>>) =>
      response.resolve(new Response(null, { status: 503 })),
  },
  {
    reason: "offline",
    settle: (response: ReturnType<typeof Promise.withResolvers<Response>>) =>
      response.reject(new TypeError("offline")),
  },
])(
  "verifies ordinary HTTP 401 against the current cookie and retains session ($reason)",
  async ({ settle }) => {
    const session = testSession(false);
    useVault.setState({ session });
    const response = Promise.withResolvers<Response>();
    const fetch = vi.fn((_path: string) => response.promise);
    vi.stubGlobal("fetch", fetch);
    report(new ApiError(401, { error: "SESSION_EXPIRED" }));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    settle(response, session);
    await vi.waitFor(() => expect(useVault.getState().error).not.toBe(""));
    expect(useVault.getState().session).toBe(session);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe("/api/me");
  },
);

it("verifies ordinary HTTP 401 against the current cookie and clears session when changed", async () => {
  const session = testSession(false);
  useVault.setState({ session });
  const response = Promise.withResolvers<Response>();
  const fetch = vi.fn((_path: string) => response.promise);
  vi.stubGlobal("fetch", fetch);
  report(new ApiError(401, { error: "SESSION_EXPIRED" }));
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  const replacement = testSession(false);
  response.resolve(Response.json(replacement));
  await vi.waitFor(() => expect(useVault.getState().session).toBeNull());
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[0]).toBe("/api/me");
});

it("verifies ordinary HTTP 401 against the current cookie and preserves a superseded replacement session", async () => {
  const session = testSession(false);
  useVault.setState({ session });
  const response = Promise.withResolvers<Response>();
  const fetch = vi.fn((_path: string) => response.promise);
  vi.stubGlobal("fetch", fetch);
  report(new ApiError(401, { error: "SESSION_EXPIRED" }));
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  const replacement = testSession(false);
  useVault.setState({ session: replacement });
  response.resolve(expired());
  await response.promise;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(useVault.getState().session).toBe(replacement);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[0]).toBe("/api/me");
});
