import * as Y from "yjs";
import { syncPullResponse } from "../../../../tests/fixtures/encrypted";
import {
  mutationSchema,
  keyBundleSchema,
  type KeyBundle,
  workspaceAccessSchema,
  envelopeSchema,
} from "@veylo/shared";
import { jsonBody } from "../../../../tests/fixtures/http";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  changePassword,
  setup,
  newWorkspace,
  decryptItem,
  encryptItem,
  itemKey,
  unlockWorkspaces,
} from "@veylo/crypto";
import { ApiError } from "@veylo/api-client";
import { createItem } from "@veylo/core";
import type { SyncEvent } from "@veylo/shared";
import { readPage, loadPage, snapshotPage } from "./page-crdt.client";
import {
  connect,
  disconnect,
  db,
  initialize,
  lockVault,
  markPageDirty,
  openVault,
  pageDocument,
  reauthenticate,
  report,
  rotate,
  save,
  syncNow,
  updatePassword,
  useVault,
  watchPage,
  stopSharing,
  switchWorkspace,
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
  vi.restoreAllMocks();
  await lockVault();
  await db.delete();
  useVault.setState(useVault.getInitialState(), true);
  vi.unstubAllGlobals();
});

it.each([false, true])(
  "recovers sharing-key publication after a lost response: %s",
  async (lostResponse) => {
    const workspace = await newWorkspace(initial.bundle, initial.keys, "Shared notes");
    let remote = workspace;
    await db.meta.put({ key: "workspaces", value: [workspace] });
    await switchWorkspace(workspace.id);
    const item = { ...createItem(), title: "preserved" };
    await save(item);
    const previousKeys = new Map(initial.keys);
    await unlockWorkspaces(previousKeys, initial.bundle, [workspace]);
    const before = (await db.items.get(item.id))!.item;
    expect(await decryptItem(itemKey(previousKeys, before), before)).toMatchObject(item);
    const events: SyncEvent[] = [];
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/options")) return Response.json({ challenge: "challenge" });
      if (path.endsWith("/verify")) return Response.json({ ok: true });
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([remote]);
      if (path.endsWith("/stop-sharing")) {
        const body = jsonBody(init);
        remote = {
          ...workspace,
          keyVersion: Number(body.baseVersion) + 1,
          access: workspaceAccessSchema.parse(body.access),
          metadata: envelopeSchema.parse(body.metadata),
        };
        if (lostResponse) throw new TypeError("response lost");
        return Response.json({ ok: true });
      }
      if (init?.method === "POST") {
        const body = mutationSchema.parse(jsonBody(init));
        const event = { item: body.item, mutationId: body.id, version: 1, cursor: 1 };
        events.push(event);
        return Response.json(event);
      }
      return syncPullResponse(path, events);
    });
    vi.stubGlobal("fetch", fetch);
    useVault.setState({ cloud: true, approved: true });
    if (lostResponse) await expect(stopSharing()).rejects.toThrow("response lost");
    else await stopSharing();
    await syncNow();
    expect(passkey.authentication).toHaveBeenCalledTimes(1);
    const publication = fetch.mock.calls.map(([path]) => path);
    expect(publication.indexOf("/api/auth/reauth/verify")).toBeLessThan(
      publication.indexOf(`/api/workspaces/${workspace.id}/stop-sharing`),
    );
    expect(useVault.getState().workspaces.find((w) => w.id === workspace.id)?.keyVersion).toBe(2);
    expect(useVault.getState().items).toEqual([item]);
    const row = (await db.items.get(item.id))!;
    expect(row.item.keyVersion).toBe(2);
    await expect(decryptItem(previousKeys.get(workspace.id)!, row.item)).rejects.toThrow();
    expect(await db.queue.count()).toBe(0);
    await lockVault();
    await openVault(initial.recoveryKey, true);
    expect(useVault.getState().items).toEqual([item]);
  },
);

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
    .fn<typeof globalThis.fetch>()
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
  const fetch = vi
    .fn(async (path: string) => {
      if (path.endsWith("/options")) return Response.json({ challenge: "challenge" });
      if (path.endsWith("/verify"))
        return Response.json({ userId: initial.bundle.id, approved: true });
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      return Response.json({ events: [], cursor: 0, more: false });
    })
    .mockResolvedValueOnce(Response.json({ error: "SESSION_EXPIRED" }, { status: 401 }));
  vi.stubGlobal("fetch", fetch);
  await expect(syncNow()).rejects.toMatchObject({ status: 401 });
  expect(useVault.getState()).toMatchObject({ cloud: false, approved: false, phase: "open" });
  expect(await db.bundle()).toEqual(initial.bundle);
  await connect("login");
  expect(useVault.getState()).toMatchObject({
    cloud: true,
    approved: true,
    syncStatus: "同期済み",
    error: "",
  });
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

it.each(["retry", "logout"])(
  "allows %s after synchronization times out without losing local data",
  async (action) => {
    await save(createItem());
    useVault.setState({ cloud: true, approved: true });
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
        cloud: true,
        approved: true,
        syncStatus: "同期を再試行します",
      });
      expect(await db.queue.count()).toBe(1);
      await syncNow();
      expect(useVault.getState().syncStatus).toBe("同期済み");
      expect(await db.queue.count()).toBe(0);
    } else {
      await logout;
      expect(fetch.mock.calls.at(-1)?.[0]).toBe("/api/logout");
      expect(useVault.getState().cloud).toBe(false);
      expect(await db.queue.count()).toBe(1);
    }
    expect(await db.items.count()).toBe(1);
    expect(await db.bundle()).toEqual(initial.bundle);
  },
);

it("reauthenticates before ending all cloud sessions and retains local keys", async () => {
  useVault.setState({ cloud: true, approved: true });
  const fetch = vi.fn(async (_path: string) => Response.json({ challenge: "challenge" }));
  vi.stubGlobal("fetch", fetch);
  await disconnect(true);
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([
    "/api/auth/reauth/options",
    "/api/auth/reauth/verify",
    "/api/sessions/revoke",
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
    if (path === "/api/me")
      return new Promise<Response>((resolve) => {
        expire = resolve;
      });
    if (path.endsWith("/options")) return Response.json({ challenge: "challenge" });
    if (path.endsWith("/verify"))
      return Response.json({ userId: initial.bundle.id, approved: false });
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

it.each(["password", "recovery", "rotation"] as const)(
  "rejects a registered vault's %s change after logout and can still reconnect",
  async (operation) => {
    useVault.setState({ cloud: true, approved: true });
    await db.meta.put({ key: "userId", value: initial.bundle.id });
    await db.meta.put({ key: "keyVersion", value: 7 });
    const fetch = vi.fn(async (path: string) => {
      if (path.endsWith("/options")) return Response.json({ challenge: "challenge" });
      if (path.endsWith("/verify"))
        return Response.json({ userId: initial.bundle.id, approved: true });
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 7 });
      if (path === "/api/workspaces") return Response.json([]);
      return Response.json({ events: [], cursor: 0, more: false });
    });
    vi.stubGlobal("fetch", fetch);
    await disconnect();
    fetch.mockClear();
    const change =
      operation === "rotation"
        ? rotate(initial.bundle.vaults[0].id, password, initial.recoveryKey)
        : updatePassword(
            operation === "recovery" ? initial.recoveryKey : password,
            "replacement master password",
            operation === "recovery",
          );
    await expect(change).rejects.toThrow("オンライン");
    expect(fetch).not.toHaveBeenCalled();
    expect(await db.bundle()).toEqual(initial.bundle);
    expect((await db.meta.get("keyVersion"))?.value).toBe(7);
    expect(useVault.getState()).toMatchObject({ phase: "open", bundle: initial.bundle });
    await connect("login");
    expect(useVault.getState()).toMatchObject({
      cloud: true,
      approved: true,
      syncStatus: "同期済み",
    });
  },
);

it.each(["offline", "unapproved", "version-only"] as const)(
  "rejects password changes for a registered vault that is %s",
  async (condition) => {
    await db.meta.put({ key: "keyVersion", value: 7 });
    useVault.setState({ cloud: condition !== "version-only", approved: condition === "offline" });
    if (condition === "offline") vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(updatePassword(password, "replacement master password")).rejects.toThrow(
      "オンライン",
    );
    expect(await db.bundle()).toEqual(initial.bundle);
    expect((await db.meta.get("keyVersion"))?.value).toBe(7);
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("requires a connection for a bound account even before its first key upload", async () => {
  await db.meta.put({ key: "userId", value: initial.bundle.id });
  await expect(updatePassword(password, "replacement master password")).rejects.toThrow(
    "オンライン",
  );
  expect(await db.bundle()).toEqual(initial.bundle);
  expect((await db.meta.get("keyVersion"))?.value).toBeUndefined();
});

it.each(["password", "rotation"] as const)(
  "keeps local-only %s changes available offline",
  async (operation) => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    if (operation === "rotation")
      await rotate(initial.bundle.vaults[0].id, password, initial.recoveryKey);
    else await updatePassword(password, "replacement master password");
    await lockVault();
    await openVault(
      operation === "rotation" ? initial.recoveryKey : "replacement master password",
      operation === "rotation",
    );
    expect(useVault.getState().phase).toBe("open");
  },
);

it("preserves the old master and local key version after a failed cloud key CAS", async () => {
  useVault.setState({ cloud: true, approved: true });
  await db.meta.put({ key: "keyVersion", value: 7 });
  const fetch = vi
    .fn<typeof globalThis.fetch>()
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
  expect(jsonBody(fetch.mock.calls[2][1]).baseVersion).toBe(7);
});

it("persists a successfully reauthenticated password change and its cloud version", async () => {
  useVault.setState({ cloud: true, approved: true });
  await db.meta.put({ key: "keyVersion", value: 7 });
  const fetch = vi
    .fn<typeof globalThis.fetch>()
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

it.each(["password", "recovery", "rotation", "sync"] as const)(
  "rolls back both local key records after a failed %s save and recovers through sync",
  async (operation) => {
    useVault.setState({ cloud: true, approved: true });
    await db.meta.put({ key: "keyVersion", value: 7 });
    const replacement = "replacement master password";
    let published: KeyBundle =
      operation === "sync"
        ? await changePassword(initial.bundle, password, replacement)
        : initial.bundle;
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/options")) return Response.json({ challenge: "challenge" });
      if (path.endsWith("/verify")) return Response.json({ ok: true });
      if (path === "/api/keys" && init?.method === "POST") {
        const payload = jsonBody(init);
        expect(payload.baseVersion).toBe(7);
        published = keyBundleSchema.parse(payload.bundle);
        return Response.json({ version: 8 });
      }
      if (path === "/api/keys") return Response.json({ bundle: published, version: 8 });
      if (path === "/api/workspaces") return Response.json([]);
      return Response.json({ events: [], cursor: 0, more: false });
    });
    vi.stubGlobal("fetch", fetch);
    const fail = (_changes: unknown, key: unknown) => {
      if (key === (operation === "sync" ? "keyVersion" : "bundle"))
        throw new DOMException("disk full", "QuotaExceededError");
    };
    db.meta.hook("updating", fail);
    try {
      const change =
        operation === "sync"
          ? syncNow()
          : operation === "rotation"
            ? rotate(initial.bundle.vaults[0].id, password, initial.recoveryKey)
            : updatePassword(
                operation === "recovery" ? initial.recoveryKey : password,
                replacement,
                operation === "recovery",
              );
      await expect(change).rejects.toThrow("disk full");
    } finally {
      db.meta.hook("updating").unsubscribe(fail);
    }
    db.close();
    await db.open();
    expect(await db.bundle()).toEqual(initial.bundle);
    expect((await db.meta.get("keyVersion"))?.value).toBe(7);
    expect(useVault.getState().bundle).toEqual(initial.bundle);
    await syncNow();
    expect(await db.bundle()).toEqual(published);
    expect((await db.meta.get("keyVersion"))?.value).toBe(8);
    expect(useVault.getState()).toMatchObject({ phase: "locked", bundle: published });
    await openVault(operation === "rotation" ? password : replacement);
    expect(useVault.getState().phase).toBe("open");
  },
);

it("reauthenticates cloud rotation before publishing keys and synchronizing", async () => {
  useVault.setState({ cloud: true, approved: true });
  await db.meta.put({ key: "keyVersion", value: 7 });
  let published: KeyBundle = initial.bundle;
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith("/options")) return Response.json({ challenge: "challenge" });
    if (path.endsWith("/verify")) return Response.json({ ok: true });
    if (path === "/api/keys" && init?.method === "POST") {
      const payload = jsonBody(init);
      expect(payload.baseVersion).toBe(7);
      published = keyBundleSchema.parse(payload.bundle);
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

it("clears reopened page state when synchronization fails after key rotation", async () => {
  const item = { ...createItem(), title: "Private page" };
  await save(item);
  useVault.setState({ cloud: true, approved: true });
  await db.meta.put({ key: "keyVersion", value: 7 });
  const close = vi.fn();
  const Socket = vi.fn(
    class {
      close = close;
    },
  );
  vi.stubGlobal("WebSocket", Socket);
  let published: KeyBundle = initial.bundle;
  let page: ReturnType<typeof pageDocument> | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/options")) return Response.json({ challenge: "challenge" });
      if (path === "/api/keys" && init?.method === "POST") {
        published = keyBundleSchema.parse(jsonBody(init).bundle);
        return Response.json({ version: 8 });
      }
      if (path === "/api/keys") return Response.json({ bundle: published, version: 8 });
      if (path === "/api/workspaces") return Response.json([]);
      if (path.startsWith("/api/sync")) {
        expect(useVault.getState()).toMatchObject({ phase: "open", items: [item] });
        page = pageDocument(item.id);
        expect(readPage(page)).toEqual(item);
        markPageDirty(item.id);
        useVault.setState({ saveFailed: true });
        watchPage(item.id);
        await vi.waitFor(() => expect(Socket).toHaveBeenCalledOnce());
        throw new TypeError("sync unavailable");
      }
      return Response.json({ ok: true });
    }),
  );

  await expect(rotate(initial.bundle.vaults[0].id, password, initial.recoveryKey)).rejects.toThrow(
    "sync unavailable",
  );
  expect(() => pageDocument(item.id)).toThrow("ページが見つかりません");
  expect(page?.doc.isDestroyed).toBe(true);
  expect(close).toHaveBeenCalledOnce();
  expect(useVault.getState()).toMatchObject({
    phase: "locked",
    items: [],
    selected: null,
    workspaces: [],
    workspaceId: null,
    unsaved: 0,
    saveFailed: false,
  });
  expect((await db.bundle())?.vaults[0].keyVersion).toBe(2);
  expect((await db.meta.get("keyVersion"))?.value).toBe(8);
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState()).toMatchObject({ phase: "open", items: [item] });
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
    syncStatus: "保管庫を解除して同期してください",
  });
});

it("releases temporary CRDT documents when unrelated conflict histories cannot merge", async () => {
  const item = createItem();
  const vault = initial.bundle.vaults[0];
  const key = initial.keys.get(vault.id)!;
  const local = loadPage(item, item.id);
  const remote = loadPage({ ...item, title: "Remote" }, crypto.randomUUID());
  const localItem = await encryptItem(key, vault.id, 1, item.id, snapshotPage(local));
  const remoteItem = await encryptItem(key, vault.id, 1, item.id, snapshotPage(remote));
  local.doc.destroy();
  remote.doc.destroy();
  await db.save(localItem);
  await db.conflicts.put({ id: item.id, local: localItem, remote: remoteItem, version: 1 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      return syncPullResponse(path, []);
    }),
  );
  const getMap = vi.spyOn(Y.Doc.prototype, "getMap");
  useVault.setState({ cloud: true, approved: true });
  await syncNow();
  const live = pageDocument(item.id).doc;
  const documents = new Set(getMap.mock.contexts);
  expect(documents.size).toBeGreaterThan(1);
  for (const document of documents) {
    if (!(document instanceof Y.Doc)) throw new Error("Expected a Y.Doc receiver");
    expect(document.isDestroyed).toBe(document !== live);
  }
  expect(await db.conflicts.count()).toBe(1);
  expect(await db.queue.count()).toBe(1);
});
