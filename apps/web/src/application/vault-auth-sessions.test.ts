import { testSession } from "../../../../tests/fixtures/session";
import { vi, expect, it } from "vite-plus/test";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("./passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import { registerFixtureHooks, passkey, initial } from "./vault-auth.fixture";
import { type SyncEvent, mutationSchema } from "@veylo/shared";
import { syncPullResponse } from "../../../../tests/fixtures/encrypted";
import { jsonBody } from "../../../../tests/fixtures/http";
import { ApiError } from "@veylo/api-client";
import { createItem } from "@veylo/core";
import {
  connect,
  connectKeys,
  checkApproval,
  disconnect,
  db,
  initialize,
  lockVault,
  pollSync,
  report,
  save,
  syncInBackground,
  syncNow,
  unlockWithPasskey,
  useVault,
} from "./vault.client";
import {
  addPasskeyWrapWithAccessKey,
  derivePasskeyKey,
  generateDeviceKeyPair,
  generateRecoveryKey,
  setupSyncedVault,
  wrapVaultAccessKeyForDevice,
} from "@veylo/crypto";
registerFixtureHooks();
it.each([true, false])(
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
      await vi.waitFor(() => expect(pull).toHaveBeenCalledOnce());
      syncInBackground({ ifIdle });
    } finally {
      pending.resolve(Response.json({ events: [], cursor: 0, more: false }));
      await syncing;
    }
    expect(pull).toHaveBeenCalledTimes(ifIdle ? 1 : 2);
  },
);
it.each(["retry", "logout"])(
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
          const mutation = mutationSchema.parse(jsonBody(init));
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
    const logout = action === "logout" ? disconnect() : undefined;
    deadline.abort(new DOMException("request timed out", "TimeoutError"));
    await failure;
    if (action === "retry") {
      expect(useVault.getState()).toMatchObject({
        session: { approved: true },
        syncStatus: "同期を再試行します",
      });
      expect(await db.queue.count()).toBe(1);
      await syncNow();
      expect(useVault.getState().syncStatus).toBe("同期済み");
      expect(await db.queue.count()).toBe(0);
    } else {
      await logout;
      expect(fetch.mock.calls.at(-1)?.[0]).toBe("/api/logout");
      expect(useVault.getState().session).toBeNull();
      expect(await db.queue.count()).toBe(1);
    }
    expect(await db.items.count()).toBe(1);
    expect(await db.bundle()).toEqual(initial.bundle);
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
  expect(await db.bundle()).toEqual(initial.bundle);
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
it("clears stale login state when checking approval reports an expired session", () => {
  useVault.setState({ session: testSession(false) });
  report(new ApiError(401, { error: "SESSION_EXPIRED" }));
  expect(useVault.getState()).toMatchObject({ session: null });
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
  expect(await db.bundle()).toEqual(initial.bundle);
});
it("discards a key response that arrives after the session ended", async () => {
  const session = testSession();
  useVault.setState({ session });
  const response = Promise.withResolvers<Response>();
  const fetch = vi.fn().mockReturnValue(response.promise);
  vi.stubGlobal("fetch", fetch);
  const keys = connectKeys();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  report(new ApiError(401, { error: "SESSION_EXPIRED" }));
  response.resolve(Response.json({ bundle: initial.bundle, version: 5 }));
  await keys;
  expect(await db.meta.get("keyVersion")).toBeUndefined();
  expect(useVault.getState().session).toBeNull();
});
it.each([new TypeError("network unavailable"), new DOMException("timeout", "TimeoutError")])(
  "retries cloud initialization after %s without an online or visibility event",
  async (error) => {
    const fetch = vi.fn(async (path: string) => {
      if (path === "/api/me")
        return Response.json({
          approved: true,
          userId: initial.bundle.id,
          deviceId: crypto.randomUUID(),
        });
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
    if (path === "/api/me")
      return new Promise<Response>((resolve) => {
        expire = resolve;
      });
    if (path.endsWith("/options")) return Response.json(authOpts);
    if (path.endsWith("/verify"))
      return Response.json({
        userId: initial.bundle.id,
        approved: false,
        deviceId: crypto.randomUUID(),
      });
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
it.each(["bundle", "bound-user"])(
  "logs out a mismatched %s account without binding or replacing local keys",
  async (kind) => {
    useVault.setState({ session: testSession() });
    const foreign = crypto.randomUUID();
    if (kind === "bound-user") await db.meta.put({ key: "userId", value: foreign });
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
    expect(await db.bundle()).toEqual(initial.bundle);
    expect((await db.meta.get("userId"))?.value).toBe(kind === "bundle" ? undefined : foreign);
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
  await db.meta.put({ key: "bundle", value: bundle });
  await db.meta.put({ key: "userId", value: bundle.id });
  await db.meta.put({ key: "deviceIdentity", value: pair });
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

it.each(["prf", "grant"] as const)(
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
      if (path === "/api/devices/grant/options")
        return Response.json({ challenge: "grant-challenge", deviceId });
      if (path === "/api/devices/grant/claim")
        return Response.json({
          grant,
          approverSignPublicKey: pair.signPublicKey,
          targetSignPublicKey: pair.signPublicKey,
          targetEncryptPublicKey: pair.encryptPublicKey,
          recoveryPublicKey: null,
        });
      if (path === "/api/workspaces") return Response.json([]);
      return syncPullResponse(path, []);
    });
    vi.stubGlobal("fetch", fetch);
    await unlockWithPasskey();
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
      if (path === "/api/me")
        return Response.json({
          approved: true,
          userId: initial.bundle.id,
          deviceId: crypto.randomUUID(),
        });
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      return syncPullResponse(path, []);
    })
    .mockResolvedValueOnce(Response.json({ error: "REQUEST_FAILED" }, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  await initialize();
  expect(useVault.getState().session).toBeNull();
  pollSync();
  await expect.poll(() => useVault.getState().session?.approved).toBe(true);
});
