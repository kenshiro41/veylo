import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { setup } from "@veylo/crypto";
import { ApiError } from "@veylo/api-client";
import {
  connect,
  disconnect,
  db,
  initialize,
  lockVault,
  openVault,
  reauthenticate,
  report,
  rotate,
  syncNow,
  updatePassword,
  useVault,
} from "./vault.client";

const passkey = vi.hoisted(() => ({ registration: vi.fn(), authentication: vi.fn() }));
vi.mock("@simplewebauthn/browser", () => ({
  startRegistration: passkey.registration,
  startAuthentication: passkey.authentication,
}));

const password = "authentication test master password";
let initial: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => {
  initial = await setup(password);
});
beforeEach(async () => {
  await db.open();
  useVault.setState(useVault.getInitialState(), true);
  await db.meta.put({ key: "bundle", value: initial.bundle });
  await openVault(initial.recoveryKey, true);
  passkey.registration.mockReset().mockResolvedValue({ id: "registration-response" });
  passkey.authentication.mockReset().mockResolvedValue({ id: "authentication-response" });
});
afterEach(async () => {
  await lockVault();
  await db.delete();
  useVault.setState(useVault.getInitialState(), true);
  vi.unstubAllGlobals();
});

it.each(["register", "login"] as const)(
  "connects an approved %s session and validates the local account before syncing",
  async (mode) => {
    const fetch = vi.fn(async (path: string) => {
      if (path.endsWith("/options")) return Response.json({ challenge: "challenge" });
      if (path.endsWith("/verify"))
        return Response.json({ userId: initial.bundle.id, approved: true });
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      return Response.json({ events: [], cursor: 0, more: false });
    });
    vi.stubGlobal("fetch", fetch);
    await connect(mode);
    expect(useVault.getState()).toMatchObject({
      cloud: true,
      approved: true,
      phase: "open",
      syncStatus: "同期済み",
    });
    expect((await db.meta.get("userId"))?.value).toBe(initial.bundle.id);
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([
      `/api/auth/${mode}/options`,
      `/api/auth/${mode}/verify`,
      "/api/keys",
      "/api/workspaces",
      "/api/sync?cursor=0",
    ]);
    const ceremony = mode === "register" ? passkey.registration : passkey.authentication;
    expect(ceremony).toHaveBeenCalledExactlyOnceWith({ optionsJSON: { challenge: "challenge" } });
  },
);

it("keeps a new pending device from reading keys or synchronizing", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ challenge: "challenge" }))
    .mockResolvedValueOnce(Response.json({ userId: initial.bundle.id, approved: false }));
  vi.stubGlobal("fetch", fetch);
  await connect("login");
  expect(useVault.getState()).toMatchObject({ cloud: true, approved: false });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("returns to login after a revoked session is detected, preserves local keys, and reconnects", async () => {
  useVault.setState({ cloud: true, approved: true });
  await db.meta.put({ key: "userId", value: initial.bundle.id });
  const fetch = vi.fn(async (path: string) => {
    if (path.endsWith("/options")) return Response.json({ challenge: "challenge" });
    if (path.endsWith("/verify")) return Response.json({ userId: initial.bundle.id, approved: true });
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
    if (path === "/api/workspaces") return Response.json([]);
    return Response.json({ events: [], cursor: 0, more: false });
  }).mockResolvedValueOnce(Response.json({ error: "SESSION_EXPIRED" }, { status: 401 }));
  vi.stubGlobal("fetch", fetch);
  await expect(syncNow()).rejects.toMatchObject({ status: 401 });
  expect(useVault.getState()).toMatchObject({ cloud: false, approved: false, phase: "open" });
  expect(await db.bundle()).toEqual(initial.bundle);
  await connect("login");
  expect(useVault.getState()).toMatchObject({ cloud: true, approved: true, syncStatus: "同期済み", error: "" });
});

it("lets an unapproved browser log out and retry without losing its local account binding", async () => {
  useVault.setState({ cloud: true, approved: false });
  await db.meta.put({ key: "userId", value: initial.bundle.id });
  const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  await disconnect();
  expect(useVault.getState()).toMatchObject({ cloud: false, approved: false, phase: "open" });
  expect((await db.meta.get("userId"))?.value).toBe(initial.bundle.id);
  expect(await db.bundle()).toEqual(initial.bundle);
});

it("reauthenticates before ending all cloud sessions and retains local keys", async () => {
  useVault.setState({ cloud: true, approved: true });
  const fetch = vi.fn(async (_path: string) => Response.json({ challenge: "challenge" }));
  vi.stubGlobal("fetch", fetch);
  await disconnect(true);
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([
    "/api/auth/reauth/options", "/api/auth/reauth/verify", "/api/sessions/revoke",
  ]);
  expect(useVault.getState()).toMatchObject({ cloud: false, approved: false, phase: "open" });
  expect(await db.bundle()).toEqual(initial.bundle);
});

it("keeps the current session when ending all sessions is cancelled", async () => {
  useVault.setState({ cloud: true, approved: true });
  passkey.authentication.mockRejectedValueOnce(new DOMException("cancelled", "NotAllowedError"));
  const fetch = vi.fn().mockResolvedValue(Response.json({ challenge: "challenge" }));
  vi.stubGlobal("fetch", fetch);
  await expect(disconnect(true)).rejects.toMatchObject({ name: "NotAllowedError" });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(useVault.getState()).toMatchObject({ cloud: true, approved: true });
});

it("clears stale login state when checking approval reports an expired session", () => {
  useVault.setState({ cloud: true, approved: false });
  report(new ApiError(401, { error: "SESSION_EXPIRED" }));
  expect(useVault.getState()).toMatchObject({ cloud: false, approved: false });
});

it("waits for stale initialization to finish before starting a new login", async () => {
  let expire!: (response: Response) => void;
  const fetch = vi.fn(async (path: string) => {
    if (path === "/api/me") return new Promise<Response>((resolve) => { expire = resolve; });
    if (path.endsWith("/options")) return Response.json({ challenge: "challenge" });
    if (path.endsWith("/verify")) return Response.json({ userId: initial.bundle.id, approved: false });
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
  expect(useVault.getState()).toMatchObject({ cloud: true, approved: false, error: "" });
});

it.each(["bundle", "bound-user"])(
  "logs out a mismatched %s account without binding or replacing local keys",
  async (kind) => {
    useVault.setState({ cloud: true, approved: true });
    const foreign = crypto.randomUUID();
    if (kind === "bound-user") await db.meta.put({ key: "userId", value: foreign });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ challenge: "challenge" }))
      .mockResolvedValueOnce(
        Response.json({ userId: kind === "bundle" ? foreign : initial.bundle.id, approved: true }),
      )
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    await expect(connect("login")).rejects.toThrow("別のアカウント");
    expect(fetch.mock.calls.at(-1)?.[0]).toBe("/api/logout");
    expect(await db.bundle()).toEqual(initial.bundle);
    expect((await db.meta.get("userId"))?.value).toBe(kind === "bundle" ? undefined : foreign);
    expect(useVault.getState().cloud).toBe(false);
  },
);

it("propagates a cancelled passkey ceremony without creating a cloud session", async () => {
  const cancellation = new DOMException("cancelled", "NotAllowedError");
  passkey.authentication.mockRejectedValueOnce(cancellation);
  const fetch = vi.fn().mockResolvedValue(Response.json({ challenge: "challenge" }));
  vi.stubGlobal("fetch", fetch);
  await expect(connect("login")).rejects.toBe(cancellation);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(useVault.getState().cloud).toBe(false);
});

it("submits reauthentication responses to the bound session endpoint", async () => {
  const fetch = vi.fn(async (_path: string, _init?: RequestInit) =>
    Response.json({ challenge: "challenge" }),
  );
  vi.stubGlobal("fetch", fetch);
  await reauthenticate();
  expect(fetch.mock.calls[0][0]).toBe("/api/auth/reauth/options");
  expect(fetch).toHaveBeenLastCalledWith(
    "/api/auth/reauth/verify",
    expect.objectContaining({ body: JSON.stringify({ id: "authentication-response" }) }),
  );
});

it("preserves the old master and local key version after a failed cloud key CAS", async () => {
  useVault.setState({ cloud: true, approved: true });
  await db.meta.put({ key: "keyVersion", value: 7 });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ challenge: "challenge" }))
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ error: "KEY_CONFLICT" }, { status: 409 }));
  vi.stubGlobal("fetch", fetch);
  await expect(updatePassword(password, "replacement master password")).rejects.toMatchObject({
    status: 409,
  });
  expect(await db.bundle()).toEqual(initial.bundle);
  expect((await db.meta.get("keyVersion"))?.value).toBe(7);
  expect(useVault.getState()).toMatchObject({ phase: "open", bundle: initial.bundle });
  expect(JSON.parse(String(fetch.mock.calls[2][1]?.body)).baseVersion).toBe(7);
});

it("persists a successfully reauthenticated password change and its cloud version", async () => {
  useVault.setState({ cloud: true, approved: true });
  await db.meta.put({ key: "keyVersion", value: 7 });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ challenge: "challenge" }))
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ version: 8 }));
  vi.stubGlobal("fetch", fetch);
  await updatePassword(password, "replacement master password");
  expect((await db.meta.get("keyVersion"))?.value).toBe(8);
  expect((await db.bundle())?.kdf.salt).not.toBe(initial.bundle.kdf.salt);
  await lockVault();
  await openVault("replacement master password");
  expect(useVault.getState().phase).toBe("open");
});

it("reauthenticates cloud rotation before publishing keys and synchronizing", async () => {
  useVault.setState({ cloud: true, approved: true });
  await db.meta.put({ key: "keyVersion", value: 7 });
  let published = initial.bundle;
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith("/options")) return Response.json({ challenge: "challenge" });
    if (path.endsWith("/verify")) return Response.json({ ok: true });
    if (path === "/api/keys" && init?.method === "POST") {
      const payload = JSON.parse(String(init.body));
      expect(payload.baseVersion).toBe(7);
      published = payload.bundle;
      return Response.json({ version: 8 });
    }
    if (path === "/api/keys") return Response.json({ bundle: published, version: 8 });
    if (path === "/api/workspaces") return Response.json([]);
    return Response.json({ events: [], cursor: 0, more: false });
  });
  vi.stubGlobal("fetch", fetch);
  await rotate(initial.bundle.vaults[0].id, password, initial.recoveryKey);
  expect((await db.meta.get("keyVersion"))?.value).toBe(8);
  expect((await db.bundle())?.vaults[0].keyVersion).toBe(2);
  expect(useVault.getState()).toMatchObject({ phase: "open", syncStatus: "同期済み" });
});

it("initializes an authenticated session and synchronizes only after approval", async () => {
  await lockVault();
  const fetch = vi.fn(async (path: string) => {
    if (path === "/api/me") return Response.json({ userId: initial.bundle.id, approved: true });
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
    if (path === "/api/workspaces") return Response.json([]);
    return Response.json({ events: [], cursor: 0, more: false });
  });
  vi.stubGlobal("fetch", fetch);
  await initialize();
  expect(useVault.getState()).toMatchObject({
    phase: "locked",
    cloud: true,
    approved: true,
    syncStatus: "同期済み",
  });
});
