import * as v from "valibot";
import { vi, expect, it } from "vite-plus/test";
import { testSession } from "../../../../../tests/fixtures/session";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("@/application/account/passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import {
  currentDb,
  registerFixtureHooks,
  password,
  initial,
} from "@/application/account/vault-auth.fixture";
import { readPage } from "@/application/pages/page-crdt.client";
import {
  initialize,
  lockVault,
  markPageDirty,
  openVault,
  pageDocument,
  rotate,
  save,
  syncNow,
  updatePassword,
  useVault,
  watchVault,
} from "@/application/vault.client";
import { createItem } from "@veylo/core";
import { changePassword, derive, seal } from "@veylo/crypto";
import { keyBundleSchema, type KeyBundle } from "@veylo/shared";
import { jsonBody } from "../../../../../tests/fixtures/http";
registerFixtureHooks();
it.each(["password", "recovery", "rotation", "sync"] as const)(
  "rolls back both local key records after a failed %s save and recovers through sync",
  async (operation) => {
    useVault.setState({ session: testSession() });
    await currentDb().meta.put({ key: "keyVersion", value: 7 });
    const replacement = "replacement master password";
    let published: KeyBundle =
      operation === "sync"
        ? await changePassword(initial.bundle, password, replacement)
        : initial.bundle;
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/options"))
        return Response.json({
          challenge: "challenge",
          rp: { name: "Veylo" },
          user: { id: "user", name: "user", displayName: "user" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          deviceId: crypto.randomUUID(),
        });
      if (path.endsWith("/verify")) return Response.json({ ok: true });
      if (path === "/api/keys" && init?.method === "POST") {
        const payload = jsonBody(init);
        expect(payload.baseVersion).toBe(7);
        published = v.parse(keyBundleSchema, payload.bundle);
        return Response.json({ version: 8 });
      }
      if (path === "/api/keys") return Response.json({ bundle: published, version: 8 });
      if (path === "/api/workspaces") return Response.json([]);
      return Response.json({ events: [], cursor: 0, more: false });
    });
    vi.stubGlobal("fetch", fetch);
    if (operation === "sync") await syncNow();
    const fail = (_changes: unknown, key: unknown) => {
      if (key === (operation === "sync" ? "keyVersion" : "bundle"))
        throw new DOMException("disk full", "QuotaExceededError");
    };
    currentDb().meta.hook("updating", fail);
    try {
      const change =
        operation === "sync"
          ? openVault(replacement)
          : operation === "rotation"
            ? rotate(initial.bundle.vaults[0].id, password, initial.recoveryKey)
            : updatePassword(
                operation === "recovery" ? initial.recoveryKey : password,
                replacement,
                operation === "recovery",
              );
      await expect(change).rejects.toThrow("disk full");
    } finally {
      currentDb().meta.hook("updating").unsubscribe(fail);
    }
    currentDb().close();
    await currentDb().open();
    expect(await currentDb().bundle()).toEqual(initial.bundle);
    expect((await currentDb().meta.get("keyVersion"))?.value).toBe(7);
    expect(useVault.getState().bundle).toEqual(initial.bundle);
    await syncNow();
    expect(await currentDb().bundle()).toEqual(initial.bundle);
    expect((await currentDb().meta.get("keyVersion"))?.value).toBe(7);
    expect(useVault.getState()).toMatchObject({
      phase: "locked",
      pendingKeys: { bundle: published, version: 8 },
    });
    await openVault(operation === "rotation" ? password : replacement);
    expect(useVault.getState().phase).toBe("open");
    expect(await currentDb().bundle()).toEqual(published);
    expect((await currentDb().meta.get("keyVersion"))?.value).toBe(8);
  },
);
it("keeps the local vault usable if a new password wrap opens to a different vault key", async () => {
  const item = createItem();
  await save(item);
  const malicious = await changePassword(initial.bundle, password, "a different master password");
  const vault = malicious.vaults[0];
  const kek = await derive("a different master password", malicious.kdf);
  vault.master = await seal(
    kek,
    crypto.getRandomValues(new Uint8Array(32)),
    JSON.stringify(["veylo", 1, "vmk", malicious.id, vault.id, vault.keyVersion, "master"]),
  );
  useVault.setState({ session: testSession() });
  await currentDb().meta.put({ key: "keyVersion", value: 1 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ bundle: malicious, version: 2 })),
  );
  await syncNow();
  await expect(openVault("a different master password")).rejects.toThrow();
  expect(await currentDb().bundle()).toEqual(initial.bundle);
  await openVault(password, false, true);
  expect(useVault.getState()).toMatchObject({ phase: "open", items: [item] });
  await lockVault();
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState()).toMatchObject({ phase: "open", items: [item] });
});
it("reauthenticates cloud rotation before publishing keys and synchronizing", async () => {
  useVault.setState({ session: testSession() });
  await currentDb().meta.put({ key: "keyVersion", value: 7 });
  let published: KeyBundle = initial.bundle;
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith("/options"))
      return Response.json({
        challenge: "challenge",
        rp: { name: "Veylo" },
        user: { id: "user", name: "user", displayName: "user" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        deviceId: crypto.randomUUID(),
      });
    if (path.endsWith("/verify")) return Response.json({ ok: true });
    if (path === "/api/keys" && init?.method === "POST") {
      const payload = jsonBody(init);
      expect(payload.baseVersion).toBe(7);
      published = v.parse(keyBundleSchema, payload.bundle);
      return Response.json({ version: 8 });
    }
    if (path === "/api/keys") return Response.json({ bundle: published, version: 8 });
    if (path === "/api/workspaces") return Response.json([]);
    return Response.json({ events: [], cursor: 0, more: false });
  });
  vi.stubGlobal("fetch", fetch);
  await rotate(initial.bundle.vaults[0].id, password, initial.recoveryKey);
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(8);
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(2);
  expect(useVault.getState()).toMatchObject({ phase: "open", syncStatus: "同期済み" });
});
it("clears reopened page state when synchronization fails after key rotation", async () => {
  const item = { ...createItem(), title: "Private page" };
  await save(item);
  useVault.setState({ session: testSession() });
  await currentDb().meta.put({ key: "keyVersion", value: 7 });
  const close = vi.fn();
  const Socket = vi.fn(
    class {
      close = close;
      addEventListener() {}
    },
  );
  vi.stubGlobal("WebSocket", Socket);
  let published: KeyBundle = initial.bundle;
  let page: ReturnType<typeof pageDocument> | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/options"))
        return Response.json({
          challenge: "challenge",
          rp: { name: "Veylo" },
          user: { id: "user", name: "user", displayName: "user" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          deviceId: crypto.randomUUID(),
        });
      if (path === "/api/keys" && init?.method === "POST") {
        published = v.parse(keyBundleSchema, jsonBody(init).bundle);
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
        watchVault();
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
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(2);
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(8);
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState()).toMatchObject({ phase: "open", items: [item] });
});
it("initializes an authenticated session and synchronizes only after approval", async () => {
  await lockVault();
  const fetch = vi.fn(async (path: string) => {
    if (path === "/api/me")
      return Response.json({
        userId: initial.bundle.id,
        approved: true,
        deviceId: crypto.randomUUID(),
      });
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
    if (path === "/api/workspaces") return Response.json([]);
    return Response.json({ events: [], cursor: 0, more: false });
  });
  vi.stubGlobal("fetch", fetch);
  await initialize();
  expect(useVault.getState()).toMatchObject({
    phase: "locked",
    session: { approved: true },
    syncStatus: "保管庫を解除して同期してください",
  });
});
