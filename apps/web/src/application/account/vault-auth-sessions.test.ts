import * as v from "valibot";
import { vi, expect, it } from "vite-plus/test";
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
import { type SyncEvent, mutationSchema } from "@veylo/shared";
import { syncPullResponse } from "../../../../../tests/fixtures/encrypted";
import { jsonBody } from "../../../../../tests/fixtures/http";
registerFixtureHooks();
it.for([true, false])(
  "only queues another pull for an explicit trigger (ifIdle=%s)",
  async (ifIdle) => {
    useVault.setState({ session: testSession() });
    const pending = Promise.withResolvers<Response>();
    const pull = vi.fn(() =>
      Promise.resolve(Response.json({ events: [], cursor: 0, more: false })),
    );
    pull.mockReturnValueOnce(pending.promise);
    vi.stubGlobal("fetch", async (path: string) => {
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      return pull();
    });
    const syncing = syncNow();
    try {
      await vi.waitFor(() => expect(pull).toHaveBeenCalledTimes(1));
      syncInBackground({ ifIdle });
    } finally {
      pending.resolve(Response.json({ events: [], cursor: 0, more: false }));
      await syncing;
    }
    expect(pull).toHaveBeenCalledTimes(ifIdle ? 1 : 2);
  },
);
it.for(["retry", "logout"])(
  "allows %s after synchronization times out without losing local data",
  async (action) => {
    await save(createItem());
    useVault.setState({ session: testSession() });
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    const events: SyncEvent[] = [];
    const fetch = vi
      .fn(async (path: string, init?: RequestInit) => {
        if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
        if (path === "/api/workspaces") return Response.json([]);
        if (path === "/api/sync" && init?.method === "POST") {
          const mutation = v.parse(mutationSchema, jsonBody(init));
          const event = { mutationId: mutation.id, item: mutation.item, version: 1, cursor: 1 };
          events.push(event);
          return Response.json(event);
        }
        return syncPullResponse(path, events);
      })
      .mockImplementationOnce(
        (_path, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      );
    vi.stubGlobal("fetch", fetch);
    const syncing = syncNow();
    const failure = expect(syncing).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const disconnecting = action === "logout" ? disconnect() : undefined;
    deadline.abort(new DOMException("request timed out", "TimeoutError"));
    await failure;
    if (action === "retry") {
      expect(useVault.getState()).toMatchObject({
        session: { approved: true },
        syncStatus: "同期を再試行します",
      });
      expect(await currentDb().queue.count()).toBe(1);
      await syncNow();
      expect(useVault.getState().syncStatus).toBe("同期済み");
      expect(await currentDb().queue.count()).toBe(0);
    } else {
      await disconnecting;
      expect(fetch.mock.calls.at(-1)?.[0]).toBe("/api/logout");
      expect(useVault.getState().session).toBeNull();
      expect(await currentDb().queue.count()).toBe(1);
    }
    expect(await currentDb().items.count()).toBe(1);
    expect(await currentDb().bundle()).toEqual(initial.bundle);
  },
);
const authOpts = {
  challenge: "challenge",
  rp: { name: "Veylo" },
  user: { id: "user", name: "user", displayName: "user" },
  pubKeyCredParams: [{ type: "public-key", alg: -7 }],
  deviceId: crypto.randomUUID(),
};
it("reauthenticates before ending all cloud sessions and retains local keys", async () => {
  useVault.setState({ session: testSession() });
  const fetch = vi.fn(async (_path: string) => Response.json(authOpts));
  vi.stubGlobal("fetch", fetch);
  await disconnect(true);
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([
    "/api/auth/reauth/options",
    "/api/auth/reauth/verify",
    "/api/sessions/revoke",
  ]);
  expect(useVault.getState()).toMatchObject({ session: null, phase: "open" });
  expect(await currentDb().bundle()).toEqual(initial.bundle);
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
  const fetch = vi
    .fn(async (path: string) => {
      if (path === "/api/me") return Response.json({ ...pending, approved: true });
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      return syncPullResponse(path, []);
    })
    .mockResolvedValueOnce(Response.json(pending));
  vi.stubGlobal("fetch", fetch);
  expect(await checkApproval()).toBe(false);
  expect(useVault.getState().session).toBe(pending);
  expect(await checkApproval()).toBe(true);
  expect(useVault.getState().session).toEqual({ ...pending, approved: true });
  fetch.mockResolvedValueOnce(Response.json({ error: "SESSION_EXPIRED" }, { status: 401 }));
  expect(await checkApproval()).toBe(false);
  expect(useVault.getState().session).toBeNull();
  expect(await currentDb().bundle()).toEqual(initial.bundle);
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
    const fetch = vi.fn(async (path: string) => {
      if (path === "/api/me") {
        return Response.json({
          approved: true,
          userId: initial.bundle.id,
          deviceId: crypto.randomUUID(),
        });
      }
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      return syncPullResponse(path, []);
    });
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
  const fetch = vi.fn(async (path: string) => {
    if (path === "/api/me") {
      return new Promise<Response>((resolve) => {
        expire = resolve;
      });
    }
    if (path.endsWith("/options")) return Response.json(authOpts);
    if (path.endsWith("/verify")) {
      return Response.json({
        userId: initial.bundle.id,
        approved: false,
        deviceId: crypto.randomUUID(),
      });
    }
    throw new Error(`Unexpected request: ${path}`);
  });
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
it.for(["bundle", "bound-user"])(
  "logs out a mismatched %s account without binding or replacing local keys",
  async (kind) => {
    useVault.setState({ session: testSession() });
    const foreign = crypto.randomUUID();
    if (kind === "bound-user") await currentDb().meta.put({ key: "userId", value: foreign });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(authOpts))
      .mockResolvedValueOnce(
        Response.json({
          userId: kind === "bundle" ? foreign : initial.bundle.id,
          approved: true,
          deviceId: crypto.randomUUID(),
        }),
      )
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    await expect(connect("login")).rejects.toThrow("別のアカウント");
    expect(fetch.mock.calls.at(-1)?.[0]).toBe("/api/logout");
    expect(await currentDb().bundle()).toEqual(initial.bundle);
    expect((await currentDb().meta.get("userId"))?.value).toBe(
      kind === "bundle" ? undefined : foreign,
    );
    expect(useVault.getState().session).toBeNull();
  },
);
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

it.for(["prf", "grant"] as const)(
  "unlocks a locked passkey vault via reauth (%s) without starting a new login session",
  async (mode) => {
    const { bundle, deviceId, pair, prfRaw, grant } = await seedPasskeyVault(mode);
    passkey.authentication.mockResolvedValueOnce({
      id: "cred-1",
      clientExtensionResults: mode === "prf" ? { prf: { results: { first: prfRaw.buffer } } } : {},
    });
    const fetch = vi.fn(async (path: string) => {
      if (path === "/api/auth/reauth/options") return Response.json({ ...authOpts, deviceId });
      if (path === "/api/auth/reauth/verify") return Response.json({ ok: true });
      if (path === "/api/keys") return Response.json({ bundle, version: 1 });
      if (path === "/api/devices/grant/options") {
        return Response.json({ challenge: "grant-challenge", deviceId });
      }
      if (path === "/api/devices/grant/claim") {
        return Response.json({
          grant,
          approverSignPublicKey: pair.signPublicKey,
          targetSignPublicKey: pair.signPublicKey,
          targetEncryptPublicKey: pair.encryptPublicKey,
          recoveryPublicKey: null,
        });
      }
      if (path === "/api/workspaces") return Response.json([]);
      return syncPullResponse(path, []);
    });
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
  const fetch = vi
    .fn(async (path: string) => {
      if (path === "/api/me") {
        return Response.json({
          approved: true,
          userId: initial.bundle.id,
          deviceId: crypto.randomUUID(),
        });
      }
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      return syncPullResponse(path, []);
    })
    .mockResolvedValueOnce(Response.json({ error: "REQUEST_FAILED" }, { status: 503 }));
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
  expect(useVault.getState().session).toEqual(pending);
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
  const fetch = vi.fn(async (path: string) => {
    if (path === "/api/me") return Response.json({ ...pending, approved: true, hasGrant });
    if (path === "/api/keys") return Response.json({ bundle: synced.bundle, version: 1 });
    if (path === "/api/workspaces") return Response.json([]);
    return syncPullResponse(path, []);
  });
  vi.stubGlobal("fetch", fetch);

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
    let meCalls = 0;
    let failMeOnce = true;
    const fetch = vi.fn(async (path: string) => {
      if (path === "/api/me") {
        meCalls++;
        if (failMeOnce) {
          failMeOnce = false;
          return Response.json({ error: "SERVER_BUSY" }, { status: 503 });
        }
        return Response.json({ ...pending, approved: true, hasGrant: true });
      }
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      return syncPullResponse(path, []);
    });
    vi.stubGlobal("fetch", fetch);

    stop1 = watchDevices();
    const ws1 = MockDeviceWebSocket.instances[0];
    ws1.dispatchEvent(new Event("open"));
    ws1.emitFrame({ type: "approval", status: "approved" });
    ws1.close(1000, "APPROVED");
    await vi.waitFor(() => expect(meCalls).toBe(1));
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
    expect(meCalls).toBe(2);
    stop1?.();
    stop1 = undefined;
    vi.useRealTimers();

    // APPROVED close alone without prior frame + concurrent checkApproval deduplicates /api/me
    meCalls = 0;
    useVault.setState({ session: pending, phase: "locked", approvalNotice: undefined });
    stop2 = watchDevices();
    const ws2 = MockDeviceWebSocket.instances[1];
    ws2.dispatchEvent(new Event("open"));
    ws2.close(1000, "APPROVED");
    await expect(checkApproval()).resolves.toBe(true);
    expect(meCalls).toBe(1);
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
    let attempt = 0;
    const challenges: string[] = [];
    passkey.authentication.mockImplementation(
      async (input: { optionsJSON?: { challenge?: string } }) => {
        if (input.optionsJSON?.challenge) challenges.push(input.optionsJSON.challenge);
        return {
          id: "cred-1",
          clientExtensionResults: { prf: { results: { first: prfRaw.slice().buffer } } },
        };
      },
    );
    const fetch = vi.fn(async (path: string) => {
      if (path === "/api/auth/reauth/options") {
        attempt++;
        return Response.json({
          ...authOpts,
          challenge: `reauth-ch-${attempt}`,
          allowCredentials: [{ id: "cred-1", type: "public-key", transports: ["internal"] }],
          deviceId,
        });
      }
      if (path === "/api/auth/reauth/verify") {
        if (attempt === 1) return Response.json({ error: code }, { status: 400 });
        return Response.json({ ok: true });
      }
      if (path === "/api/keys") return Response.json({ bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      return syncPullResponse(path, []);
    });
    vi.stubGlobal("fetch", fetch);
    try {
      await unlockWithPasskey();
      expect.unreachable("Expected first reauth attempt to fail");
    } catch (error) {
      report(error);
    }
    expect(useVault.getState().error).toMatch(expectedMessage);
    expect(useVault.getState().phase).toBe("locked");

    await unlockWithPasskey();
    await expect.poll(() => useVault.getState().syncStatus).toBe("同期済み");
    expect(useVault.getState().phase).toBe("open");
    expect(challenges).toEqual(["reauth-ch-1", "reauth-ch-2"]);
    expect(fetch.mock.calls.map(([path]) => path)).not.toContain("/api/devices/grant/options");
  },
);

const expired = () => Response.json({ error: "SESSION_EXPIRED" }, { status: 401 });

it.for(["rotated", "expired", "offline", "503", "changed"] as const)(
  "retains encrypted edits across a %s session and retries only in the same account",
  async (reason) => {
    await save(createItem());
    const session = testSession();
    useVault.setState({ session });
    const queued = await currentDb().queue.toArray();
    expect(queued).toHaveLength(1);
    const events: SyncEvent[] = [];
    let verified = false;
    let first = true;
    const probe = () => {
      if (reason === "expired") return expired();
      if (first) {
        first = false;
        if (reason === "offline") throw new TypeError("offline");
        if (reason === "503" || reason === "changed") return new Response(null, { status: 503 });
      }
      if (reason === "changed") return Response.json(testSession());
      verified = true;
      return Response.json(session);
    };
    const fetch = vi
      .fn(async (path: string, init?: RequestInit) => {
        if (path === "/api/me") return probe();
        if (!verified) throw new Error("sync resumed before session verification");
        if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
        if (path === "/api/workspaces") return Response.json([]);
        if (path === "/api/sync" && init?.method === "POST") {
          const mutation = v.parse(mutationSchema, jsonBody(init));
          const event = { mutationId: mutation.id, item: mutation.item, version: 1, cursor: 1 };
          events.push(event);
          return Response.json(event);
        }
        return syncPullResponse(path, events);
      })
      .mockResolvedValueOnce(expired());
    vi.stubGlobal("fetch", fetch);
    await expect(syncNow()).rejects.toThrow();
    expect(useVault.getState()).toMatchObject({
      phase: "open",
      session: reason === "expired" ? null : session,
    });
    expect(await currentDb().queue.toArray()).toEqual(queued);
    if (reason === "changed") {
      await expect(syncNow()).rejects.toMatchObject({ status: 401 });
      expect(useVault.getState().session).toBeNull();
      expect(await currentDb().queue.toArray()).toEqual(queued);
      expect(events).toHaveLength(0);
      return;
    }
    if (reason === "expired") {
      verified = true;
      useVault.setState({ session });
    }
    await syncNow();
    expect(events).toHaveLength(1);
    expect(await currentDb().queue.count()).toBe(0);
  },
);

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
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/api/keys"]);
  });
  await expect(syncNow()).rejects.toMatchObject({ status: 401 });
  expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/api/keys", "/api/me"]);
  expect(useVault.getState().session).toBeNull();
  expect(await currentDb().queue.toArray()).toEqual(queued);
});

it("finishes logout when in-flight sync returns 401 during teardown", async () => {
  useVault.setState({ session: testSession() });
  const response = Promise.withResolvers<Response>();
  const fetch = vi.fn(async (path: string) =>
    path === "/api/logout" ? Response.json({ ok: true }) : response.promise,
  );
  vi.stubGlobal("fetch", fetch);
  const syncing = expect(syncNow()).rejects.toMatchObject({ status: 401 });
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  const ending = logout();
  await expect.poll(() => useVault.getState().phase).toBe("locked");
  response.resolve(expired());
  await Promise.all([syncing, ending]);
  expect(useVault.getState()).toMatchObject({ phase: "setup", session: null });
  expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/api/keys", "/api/logout"]);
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
  let rotated = false;
  const fetch = vi.fn(async (path: string, _init?: RequestInit) => {
    if (path === "/api/me") return rotated ? Response.json(session) : expired();
    return invitation.promise;
  });
  vi.stubGlobal("fetch", fetch);
  const pending = inviteToWorkspace().catch(report);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  await withSessionChange(async () => {
    invitation.resolve(expired());
    await pending;
    rotated = true;
  });
  await expect.poll(() => useVault.getState().error).toContain("操作を再試行");
  expect(useVault.getState().session).toBe(session);
  expect(fetch.mock.calls.map(([path, init]) => [path, init?.method ?? "GET"])).toEqual([
    [`/api/workspaces/${workspace.id}/invitations`, "POST"],
    ["/api/me", "GET"],
  ]);
});

it.for(["account", "device", "approval"] as const)(
  "ends the old cloud session when a 401 probe detects a change in %s",
  async (change) => {
    const session = testSession();
    useVault.setState({ session });
    const current = { ...session };
    if (change === "account") current.userId = crypto.randomUUID();
    if (change === "device") current.deviceId = crypto.randomUUID();
    if (change === "approval") current.approved = false;
    vi.stubGlobal("fetch", async () => Response.json(current));
    report(new ApiError(401, { error: "SESSION_EXPIRED" }));
    await expect.poll(() => useVault.getState().session).toBeNull();
    expect(useVault.getState().phase).toBe("open");
  },
);

it.for(["rotated", "changed", "503", "offline", "superseded"] as const)(
  "verifies ordinary HTTP 401 against the current cookie (%s)",
  async (reason) => {
    const session = testSession(false);
    useVault.setState({ session });
    const response = Promise.withResolvers<Response>();
    const fetch = vi.fn((_path: string) => response.promise);
    vi.stubGlobal("fetch", fetch);
    report(new ApiError(401, { error: "SESSION_EXPIRED" }));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const replacement = testSession(false);
    if (reason === "superseded") useVault.setState({ session: replacement });
    if (reason === "offline") response.reject(new TypeError("offline"));
    else if (reason === "503") response.resolve(new Response(null, { status: 503 }));
    else if (reason === "changed") response.resolve(Response.json(replacement));
    else if (reason === "superseded") response.resolve(expired());
    else response.resolve(Response.json(session));
    if (reason === "superseded") {
      await response.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(useVault.getState().session).toBe(replacement);
    } else if (reason === "changed") {
      await vi.waitFor(() => expect(useVault.getState().session).toBeNull());
    } else {
      await vi.waitFor(() => expect(useVault.getState().error).not.toBe(""));
      expect(useVault.getState().session).toBe(session);
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe("/api/me");
  },
);
