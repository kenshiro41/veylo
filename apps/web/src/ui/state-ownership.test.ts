import { QueryClientProvider, type Query, type QueryClient } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterContextProvider } from "@tanstack/react-router";
import { createElement, type ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import * as v from "valibot";
import { afterEach, assert, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import {
  closeAccountStore,
  lockVault,
  openAccountStore,
  openVault,
  save,
  useVault,
} from "@/application/vault.client";
import { routeTree } from "@/routeTree.gen";
import App from "@/ui/app.client";
import { BrowserRuntimeOwner } from "@/ui/browser-runtime-owner";
import DeviceSettings from "@/ui/devices/devices.client";
import Panels from "@/ui/panels.client";
import type * as QueryClientModule from "@/ui/query-client";
import { createQueryClient } from "@/ui/query-client";
import WorkspaceSettings from "@/ui/workspaces/workspace-settings.client";
import { createItem } from "@veylo/core";
import { keyBundleSchema } from "@veylo/shared";
import { deleteAllAccountStores, registerAccount } from "@veylo/storage";
import { routeFetch } from "../../../../tests/fixtures/http";
import legacy from "../../../../tests/fixtures/legacy-backup.json";
import { testSession } from "../../../../tests/fixtures/session";
import { FakeSocket } from "../../../../tests/fixtures/socket";

const captured = vi.hoisted(() => ({
  client: undefined as QueryClient | undefined,
}));

vi.mock("@simplewebauthn/browser", () => ({
  startAuthentication: vi.fn(async () => ({
    id: "authentication-response",
    clientExtensionResults: {},
  })),
  startRegistration: vi.fn(async () => ({
    id: "registration-response",
    rawId: "registration-response",
    type: "public-key",
    response: {},
    clientExtensionResults: {},
  })),
}));

vi.mock("@/ui/query-client", async (importOriginal) => {
  const original = await importOriginal<typeof QueryClientModule>();
  return {
    ...original,
    createQueryClient: () => {
      captured.client = original.createQueryClient();
      return captured.client;
    },
  };
});

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;
const bundle = v.parse(keyBundleSchema, legacy.bundle);

beforeEach(async () => {
  localStorage.clear();
  await deleteAllAccountStores();
  useVault.reset();
  queryClient = createQueryClient();
  captured.client = undefined;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  flushSync(() => root.unmount());
  queryClient.clear();
  captured.client?.clear();
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  container.remove();
  useVault.reset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const syncSockets = () =>
  FakeSocket.instances.filter((socket) => socket.url.pathname === "/api/sync/socket");
const deviceSockets = () =>
  FakeSocket.instances.filter((socket) => socket.url.pathname === "/api/devices/socket");

const renderWithQuery = (element: ReactElement) =>
  flushSync(() =>
    root.render(createElement(QueryClientProvider, { client: queryClient }, element)),
  );

function stubAppFetch() {
  return routeFetch(
    {
      "/api/me": () => {
        throw new TypeError("offline");
      },
      "/api/devices": () =>
        Response.json([
          {
            id: crypto.randomUUID(),
            name: "Secret Device Name",
            status: "approved",
            createdAt: 1,
            lastSeenAt: 1,
          },
        ]),
      "/api/sessions": () => Response.json([]),
      "/api/sessions/events": () => Response.json([]),
      "/api/workspaces": () => Response.json([]),
      "/api/keys": () => Response.json({ bundle, version: 1 }),
    },
    (path) => {
      if (path.endsWith("/invitations")) return Response.json([]);
      if (path.includes("/members")) {
        return Response.json([
          { id: crypto.randomUUID(), userId: crypto.randomUUID(), role: "viewer" },
        ]);
      }
      return Response.json({ events: [], cursor: 0, more: false });
    },
  );
}

function getWorkspaceQueries(workspaceId: string) {
  return captured.client?.getQueryCache().findAll({ queryKey: ["workspaces", workspaceId] }) ?? [];
}

function createSparePasskeyFetch(deviceId: string) {
  let passkeyListCalls = 0;
  let passkeyVerifyCalls = 0;
  const fetchMock = routeFetch(
    {
      "/api/devices": () =>
        Response.json([
          { id: deviceId, name: "D1", status: "approved", createdAt: 1, lastSeenAt: 1 },
        ]),
      "/api/sessions": () => Response.json([]),
      "/api/sessions/events": () => Response.json([]),
      "/api/me": () =>
        Response.json({
          approved: true,
          userId: bundle.id,
          deviceId,
          encryptedDisplayName: null,
        }),
      "/api/auth/passkeys": () => {
        passkeyListCalls++;
        return Response.json([{ id: "pk-1", unlocks: false }]);
      },
      "/api/auth/reauth/options": () => Response.json({ challenge: "c", deviceId }),
      "/api/auth/passkeys/options": () =>
        Response.json({
          challenge: "c",
          rp: { name: "Veylo", id: "localhost" },
          user: { id: "u", name: "u", displayName: "u" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        }),
      "/api/auth/passkeys/verify": () => {
        passkeyVerifyCalls++;
        return Response.json({ ok: true });
      },
    },
    () => Response.json({ ok: true }),
  );
  return {
    fetchMock,
    getPasskeyListCalls: () => passkeyListCalls,
    getPasskeyVerifyCalls: () => passkeyVerifyCalls,
  };
}

const scopeTransitionCases = [
  {
    transition: "account" as const,
    nextState: (_userA: string, device1: string) => ({
      session: { approved: true, userId: crypto.randomUUID(), deviceId: device1 },
    }),
    staleQueries: (queries: Query[], userA: string, _device1: string) =>
      queries.filter((q) => q.queryKey.includes(userA)),
  },
  {
    transition: "device" as const,
    nextState: (userA: string, _device1: string) => ({
      session: { approved: true, userId: userA, deviceId: crypto.randomUUID() },
    }),
    staleQueries: (queries: Query[], _userA: string, device1: string) =>
      queries.filter((q) => q.queryKey.includes(device1)),
  },
  {
    transition: "approval" as const,
    nextState: (userA: string, device1: string) => ({
      session: { approved: false, userId: userA, deviceId: device1 },
    }),
    staleQueries: (queries: Query[]) => queries,
  },
  {
    transition: "expired" as const,
    nextState: () => ({ session: null }),
    staleQueries: (queries: Query[]) => queries,
  },
];

it("clears QueryCache and DOM plaintext on lock and open->locked phase transitions", async () => {
  FakeSocket.instances.length = 0;
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("fetch", stubAppFetch());
  const store = await openAccountStore(bundle.id);
  registerAccount(bundle.id, "cloud", true);
  await store.meta.put({ key: "bundle", value: bundle });
  await openVault("BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc");
  const item = { ...createItem(), title: "Confidential UI Title" };
  await save(item);
  const session = { ...testSession(), userId: bundle.id };
  useVault.setState({ selected: item.id, session });
  const history = createMemoryHistory({ initialEntries: ["/"] });
  const router = createRouter({ routeTree, history });
  const routerProps = {
    router,
    children: createElement(BrowserRuntimeOwner, null, createElement(App)),
  };
  flushSync(() => root.render(createElement(RouterContextProvider, routerProps)));
  await expect.element(page.getByLabelText("ページタイトル")).toHaveValue("Confidential UI Title");
  expect(history.location.pathname).toBe(`/${bundle.vaults[0].id}/pages/${item.id}`);
  expect(syncSockets()).toHaveLength(1);
  expect(deviceSockets()).toHaveLength(1);
  const [firstSync] = syncSockets();
  const [firstDevice] = deviceSockets();
  navigator.serviceWorker.dispatchEvent(
    new MessageEvent("message", { data: { type: "veylo-push", url: "/?settings=devices" } }),
  );
  await expect
    .element(page.getByRole("tab", { name: "アカウントと端末", exact: true }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(page.getByText("Secret Device Name", { exact: true })).toBeVisible();
  expect(captured.client?.getQueryCache().getAll().length).toBeGreaterThan(0);

  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await expect
    .element(page.getByRole("heading", { name: "パスキーへ移行する", exact: true }))
    .toBeVisible();
  expect(firstSync.readyState).toBe(3);
  expect(firstDevice.readyState).toBe(3);
  expect(syncSockets()).toHaveLength(1);
  expect(deviceSockets()).toHaveLength(1);
  expect(captured.client?.getQueryCache().getAll()).toStrictEqual([]);
  expect(document.body.textContent).not.toContain("Confidential UI Title");
  expect(document.body.textContent).not.toContain("Secret Device Name");

  await openVault("BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc");
  useVault.setState({ session });
  expect(useVault.getState().selected).toBe(item.id);
  expect(history.location.pathname).toBe(`/${bundle.vaults[0].id}/pages/${item.id}`);
  expect(syncSockets()).toHaveLength(2);
  expect(deviceSockets()).toHaveLength(2);
  const secondSync = syncSockets()[1];
  const secondDevice = deviceSockets()[1];
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page.getByRole("tab", { name: "アカウントと端末", exact: true }).click();
  await expect.element(page.getByText("Secret Device Name", { exact: true })).toBeVisible();
  flushSync(() => useVault.setState({ phase: "locked", items: [], selected: null }));
  expect(secondSync.readyState).toBe(3);
  expect(secondDevice.readyState).toBe(3);
  expect(syncSockets()).toHaveLength(2);
  expect(deviceSockets()).toHaveLength(2);
  expect(captured.client?.getQueryCache().getAll()).toStrictEqual([]);
});

it.for(scopeTransitionCases)(
  "clears QueryCache on $transition scope transition",
  async ({ nextState, staleQueries }) => {
    vi.stubGlobal("fetch", stubAppFetch());
    const userA = bundle.id;
    const device1 = crypto.randomUUID();
    await openAccountStore(userA);
    registerAccount(userA, "cloud", true);
    useVault.setState({
      phase: "open",
      bundle,
      accountId: userA,
      session: { approved: true, userId: userA, deviceId: device1 },
    });
    flushSync(() => root.render(createElement(BrowserRuntimeOwner, null, createElement(App))));
    await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
    await page.getByRole("tab", { name: "アカウントと端末", exact: true }).click();
    await expect.element(page.getByText("Secret Device Name", { exact: true })).toBeVisible();
    assert(captured.client);
    expect(captured.client.getQueryCache().getAll().length).toBeGreaterThan(0);

    const clearSpy = vi.spyOn(captured.client, "clear");
    flushSync(() => useVault.setState(nextState(userA, device1)));
    expect(clearSpy).toHaveBeenCalled();
    const queries = captured.client.getQueryCache().getAll();
    expect(staleQueries(queries, userA, device1)).toStrictEqual([]);
  },
);

it("evicts workspace member and invitation queries on workspace switch and dialog close", async () => {
  const wsA = {
    id: crypto.randomUUID(),
    ownerId: bundle.id,
    name: "WS A",
    metadata: null,
    access: { vaultId: bundle.vaults[0].id, keyVersion: 1, wrappedKey: bundle.vaults[0].master },
  };
  const wsB = { ...wsA, id: crypto.randomUUID(), name: "WS B" };
  vi.stubGlobal("fetch", stubAppFetch());
  useVault.setState({
    phase: "open",
    bundle,
    workspaces: [wsA, wsB],
    workspaceId: wsA.id,
    session: { ...testSession(), userId: bundle.id },
  });
  flushSync(() => root.render(createElement(BrowserRuntimeOwner, null, createElement(App))));
  await page.getByRole("button", { name: /^ワークスペースを切り替え / }).click();
  await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
  await expect.element(page.getByRole("button", { name: "メンバー一覧を更新" })).toBeVisible();
  const queries = () => getWorkspaceQueries(wsA.id);
  expect(queries().map(({ queryKey }) => queryKey[2])).toStrictEqual(["members"]);
  await page.getByRole("button", { name: "未使用の招待を管理" }).click();
  await expect.element(page.getByText("未使用の招待はありません。")).toBeVisible();
  expect(queries().map(({ queryKey }) => queryKey[2])).toStrictEqual(["members", "invitations"]);

  flushSync(() => useVault.setState({ workspaceId: wsB.id }));
  expect(queries()).toHaveLength(0);

  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect.poll(() => captured.client?.getQueryCache().getAll().length).toBe(0);
});

it("does not refetch passkeys on spare registration when passkey list is collapsed or unmounted", async () => {
  const deviceId = crypto.randomUUID();
  const store = await openAccountStore(bundle.id);
  registerAccount(bundle.id, "cloud", true);
  await store.meta.put({ key: "bundle", value: bundle });
  useVault.setState({
    phase: "open",
    bundle,
    session: { approved: true, userId: bundle.id, deviceId },
  });
  const { fetchMock, getPasskeyListCalls, getPasskeyVerifyCalls } =
    createSparePasskeyFetch(deviceId);
  vi.stubGlobal("fetch", fetchMock);
  renderWithQuery(createElement(DeviceSettings, { close: vi.fn() }));
  await page.getByText("パスキーを管理", { exact: true }).click();
  await page.getByRole("button", { name: "予備のパスキーを登録", exact: true }).click();
  await expect.element(page.getByText("予備のパスキーを登録しました")).toBeVisible();
  expect(getPasskeyVerifyCalls()).toBe(1);
  expect(getPasskeyListCalls()).toBe(0);

  renderWithQuery(createElement(WorkspaceSettings, { devices: vi.fn() }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(queryClient.getQueryCache().getAll()).toStrictEqual([]);
});

it("ignores post-unmount conflict resolution updates when ConflictsDialog closes mid-request", async () => {
  const item = createItem();
  const store = await openAccountStore(bundle.id);
  registerAccount(bundle.id, "local", true);
  await store.meta.put({ key: "bundle", value: bundle });
  await openVault("BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc");
  await save(item);
  const stored = (await store.items.get(item.id))?.item;
  assert(stored);
  await store.conflicts.put({ id: item.id, local: stored, remote: stored, version: 2 });
  const origEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  const gate = Promise.withResolvers<void>();
  const encryptSpy = vi.spyOn(crypto.subtle, "encrypt").mockImplementationOnce(async (...args) => {
    await gate.promise;
    return origEncrypt(...args);
  });
  renderWithQuery(createElement(Panels, { panel: "conflicts", close: vi.fn(), open: vi.fn() }));
  await expect.element(page.getByRole("button", { name: "この端末を残す" })).toBeVisible();
  await page.getByRole("button", { name: "この端末を残す" }).click();
  await vi.waitFor(() => expect(encryptSpy).toHaveBeenCalledTimes(1));
  flushSync(() => root.render(null));
  gate.resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(useVault.getState().error).toBe("");
  await expect.poll(() => store.conflicts.count()).toBe(0);
});
