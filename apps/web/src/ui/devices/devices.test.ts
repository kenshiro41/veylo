import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { formatApprovalRequest } from "@/application/devices/device-trust.client";
import {
  closeAccountStore,
  lockVault,
  openAccountStore,
  openVault,
  useVault,
} from "@/application/vault.client";
import Gate from "@/ui/account/gate.client";
import { DeviceApprovalDialog } from "@/ui/devices/device-approval.client";
import DeviceSettings from "@/ui/devices/devices.client";
import { useAppLink } from "@/ui/hooks/use-app-link";
import { createQueryClient } from "@/ui/query-client";
import { WorkspaceInvitationDialog } from "@/ui/workspaces/workspace-invitation.client";
import { generateDeviceKeyPair, generateRecoveryKey, setupSyncedVault } from "@veylo/crypto";
import { PQ_REVIEW, type Session } from "@veylo/shared";
import { deleteAllAccountStores, registerAccount } from "@veylo/storage";
import { routeFetch } from "../../../../../tests/fixtures/http";
import { managedSession, testSession } from "../../../../../tests/fixtures/session";

vi.mock("@simplewebauthn/browser", () => ({
  startAuthentication: vi.fn(async () => ({
    id: "authentication-response",
    clientExtensionResults: {},
  })),
}));

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;
const fetch = vi.fn<typeof globalThis.fetch>();
beforeEach(async () => {
  await deleteAllAccountStores();
  useVault.reset();
  queryClient = createQueryClient();
  fetch.mockReset();
  vi.stubGlobal("fetch", fetch);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  flushSync(() => root.unmount());
  queryClient.clear();
  container.remove();
  await lockVault();
  closeAccountStore();
  useVault.reset();
  await deleteAllAccountStores();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const renderWithQuery = (element: ReactElement) =>
  flushSync(() =>
    root.render(createElement(QueryClientProvider, { client: queryClient }, element)),
  );
const mount = () => renderWithQuery(createElement(DeviceSettings, { close: vi.fn() }));
const device = (status: "pending" | "approved" | "revoked") => ({
  id: crypto.randomUUID(),
  name: `${status} device`,
  status,
  createdAt: 0,
  lastSeenAt: 0,
});
async function enrolledDevice(
  status: "pending" | "approved" | "revoked",
  id = crypto.randomUUID(),
) {
  const pair = await generateDeviceKeyPair(id);
  return {
    id,
    name: `${status} device`,
    status,
    createdAt: 0,
    lastSeenAt: 0,
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    keyFingerprint: pair.fingerprint,
  };
}
async function openSyncedApprover(approverId: string) {
  const recovery = generateRecoveryKey();
  const synced = await setupSyncedVault(recovery);
  const approverPair = await generateDeviceKeyPair(approverId);
  const store = await openAccountStore(synced.bundle.id);
  registerAccount(synced.bundle.id, "cloud", true);
  await store.meta.put({ key: "bundle", value: synced.bundle });
  await store.meta.put({ key: "userId", value: synced.bundle.id });
  await store.meta.put({ key: "deviceIdentity", value: approverPair });
  await store.meta.put({ key: "keyVersion", value: 1 });
  await openVault(recovery);
  const session = { ...testSession(true), userId: synced.bundle.id, deviceId: approverId };
  flushSync(() => useVault.setState({ session }));
  return session;
}

function textareaValue(value: HTMLElement | SVGElement) {
  if (value instanceof HTMLTextAreaElement) return value.value;
  throw new Error("Expected textarea");
}

function approvalRequest(
  session: Pick<Session, "userId" | "deviceId">,
  fingerprint = "A".repeat(43),
) {
  return { userId: session.userId, deviceId: session.deviceId, fingerprint, nonce: "B".repeat(43) };
}

function restoreLocationOnFinish() {
  const originalUrl = location.href;
  onTestFinished(() => window.history.replaceState(window.history.state, "", originalUrl));
}

function createRouteJsonFetch(routes: Record<string, unknown>, fallback: unknown = { ok: true }) {
  return async (url: string | URL | Request) => {
    const key = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
    return Response.json(key in routes ? routes[key] : fallback);
  };
}

function createApproveSecondDeviceFetch(
  current: Awaited<ReturnType<typeof enrolledDevice>>,
  first: Awaited<ReturnType<typeof enrolledDevice>>,
  second: Awaited<ReturnType<typeof enrolledDevice>>,
) {
  const ok = () => Response.json({ challenge: "challenge", deviceId: current.id, ok: true });
  return routeFetch(
    {
      "/api/devices": () => Response.json([current, first, second]),
      "/api/sessions": () => Response.json([]),
      "/api/sessions/events": () => Response.json([]),
      [`/api/devices/${second.id}/approve`]: () => {
        second.status = "approved";
        return ok();
      },
    },
    ok,
  );
}

function createLogoutPendingFetch(
  current: ReturnType<typeof device>,
  logoutResponse: ReturnType<typeof Promise.withResolvers<Response>>,
) {
  return routeFetch(
    {
      "/api/devices": () => Response.json([current]),
      "/api/sessions": () => Response.json([managedSession(current.id)]),
      "/api/sessions/events": () => Response.json([]),
      "/api/logout": () => logoutResponse.promise,
    },
    () => {
      throw new Error("Unexpected request");
    },
  );
}

const loadedPasskeys = () =>
  Response.json([
    { id: "passkey-primary-1", unlocks: true },
    { id: "passkey-spare-2", unlocks: false },
  ]);

function createPasskeyRetryFetch(current: ReturnType<typeof device>) {
  const passkeys = vi
    .fn<() => Response>()
    .mockReturnValueOnce(Response.json({ error: "unavailable" }, { status: 500 }))
    .mockImplementation(loadedPasskeys);
  return routeFetch(
    {
      "/api/devices": () => Response.json([current]),
      "/api/sessions": () => Response.json([]),
      "/api/sessions/events": () => Response.json([]),
      "/api/auth/passkeys": () => passkeys(),
    },
    () => Response.json({ ok: true }),
  );
}

const unavailableEventsResponse = () => new Response(null, { status: 503 });

function createSecurityHistoryFetch(
  current: Awaited<ReturnType<typeof enrolledDevice>>,
  own: ReturnType<typeof managedSession>,
  target: ReturnType<typeof managedSession>,
) {
  let sessions = [own, target];
  let eventsResponse = unavailableEventsResponse;
  const ok = () => Response.json({ challenge: "challenge", deviceId: current.id, ok: true });
  const handler = routeFetch(
    {
      "/api/devices": () => Response.json([current]),
      "/api/sessions": () => Response.json(sessions),
      "/api/sessions/events": () => eventsResponse(),
      [`/api/sessions/${target.managementId}/revoke`]: () => {
        sessions = [own];
        return ok();
      },
    },
    ok,
  );
  return {
    handler,
    setOnline: () => {
      eventsResponse = () => Response.json([{ id: 1, kind: "recovery", createdAt: 1 }]);
    },
  };
}

it("requests no device data before login and device approval", async () => {
  mount();
  await expect.element(page.getByRole("button", { name: "パスキーを設定して同期" })).toBeVisible();
  flushSync(() => useVault.setState({ session: testSession(false) }));
  await expect.element(page.getByText("承認が反映されない場合")).toBeVisible();
  expect(fetch).not.toHaveBeenCalled();
});

it.for([
  {
    screen: "gate",
    createView: () => createElement(Gate, { onRestore: vi.fn(), showError: true }),
  },
  { screen: "settings", createView: () => createElement(DeviceSettings, { close: vi.fn() }) },
])(
  "shows and copies the pending browser's full approval request in $screen",
  async ({ createView }) => {
    const session = testSession(false);
    const request = approvalRequest(session);
    const token = formatApprovalRequest(request);
    useVault.setState({ session, approvalRequest: request });
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    renderWithQuery(createView());
    await expect
      .element(page.getByRole("button", { name: "承認QRコードを表示", exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "承認確認情報", exact: true }))
      .not.toBeInTheDocument();
    await page.getByText("手動で承認する", { exact: true }).click();
    await expect
      .element(page.getByRole("textbox", { name: "承認確認情報", exact: true }))
      .toBeVisible();
    await page.getByText("リンクを開けない場合", { exact: true }).click();
    const input = page.getByRole("textbox", { name: "承認リクエスト", exact: true });
    await expect.element(input).toHaveValue(token);
    expect(input.element()).toHaveAttribute("readonly");
    await page.getByRole("button", { name: "承認リンクをコピー", exact: true }).click();
    await expect
      .element(page.getByText("承認リンクをコピーしました", { exact: true }))
      .toBeVisible();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(
      `${location.origin}/#approve-device=${token}`,
    );
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.for([
  {
    status: "revoked" as const,
    rowStatus: "revoked" as const,
    targetId: (rowId: string) => rowId,
  },
  {
    status: "unmatched" as const,
    rowStatus: "pending" as const,
    targetId: () => crypto.randomUUID(),
  },
])("offers no approval for a link to an $status device", async ({ rowStatus, targetId }) => {
  const row = device(rowStatus);
  const session = testSession();
  await openAccountStore(session.userId);
  useVault.setState({ session });
  fetch.mockResolvedValueOnce(Response.json([row]));
  renderWithQuery(
    createElement(DeviceApprovalDialog, {
      id: targetId(row.id),
      close: vi.fn(),
      devices: vi.fn(),
    }),
  );
  await expect
    .element(page.getByText("このアカウントに該当する端末が見つかりません。"))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "この端末を承認" }))
    .not.toBeInTheDocument();
  expect(fetch.mock.calls.map(([url]) => url)).toStrictEqual(["/api/devices"]);
});

function DialogFromLocation() {
  const { link, dismiss } = useAppLink();
  if (!link) return null;
  if (link.kind === "workspace-invitation") {
    return createElement(WorkspaceInvitationDialog, {
      invitation: link.code,
      close: dismiss,
      devices: dismiss,
    });
  }
  if (link.kind !== "device-approval") return null;
  return createElement(DeviceApprovalDialog, {
    id: link.deviceId,
    request: link.request,
    close: dismiss,
    devices: dismiss,
  });
}

it("uses an approval link only to select the exact pending device before confirmation", async () => {
  const approverId = crypto.randomUUID();
  const decoy = await enrolledDevice("pending");
  const target = await enrolledDevice("pending");
  const session = await openSyncedApprover(approverId);
  useVault.setState({ session: null });
  const request = formatApprovalRequest(
    approvalRequest({ userId: session.userId, deviceId: target.id }, target.keyFingerprint),
  );
  restoreLocationOnFinish();
  window.history.replaceState(window.history.state, "", "/#page=unrelated");
  fetch.mockImplementation(
    createRouteJsonFetch(
      { "/api/devices": [decoy, target] },
      { challenge: "challenge", deviceId: approverId },
    ),
  );
  renderWithQuery(createElement(DialogFromLocation));
  expect(location.hash).toBe("#page=unrelated");
  window.history.replaceState(window.history.state, "", `/#approve-device=${request}`);
  flushSync(() => window.dispatchEvent(new PopStateEvent("popstate")));
  expect(location.hash).toBe("");
  await expect
    .element(page.getByText("このアカウントの承認済み端末でログインしてください。"))
    .toBeVisible();
  expect(fetch).not.toHaveBeenCalled();
  flushSync(() => useVault.setState({ session }));
  await expect
    .element(page.getByText("新しい端末から直接受け取ったリンクであることを確認してください。"))
    .toBeVisible();
  expect(fetch.mock.calls.map(([url]) => url)).toStrictEqual(["/api/devices"]);
  await page.getByRole("button", { name: "この端末を承認" }).click();
  const confirmation = page.getByRole("textbox", { name: "承認確認情報", exact: true });
  await expect.element(confirmation).toBeVisible();
  expect(textareaValue(confirmation.element())).toMatch(/^.+\..+\..+\..+$/);
  await expect
    .poll(() => fetch.mock.calls.map(([url]) => url))
    .toStrictEqual([
      "/api/devices",
      "/api/auth/reauth/options",
      "/api/auth/reauth/verify",
      `/api/devices/${target.id}/approve`,
      "/api/devices",
    ]);
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect
    .element(page.getByRole("dialog", { name: "新しい端末の承認" }))
    .not.toBeInTheDocument();
});

it.for(["/#approve-device=invalid", "/?device=invalid#approve-device=invalid"])(
  "discards a malformed approval link without contacting the API: %s",
  (path) => {
    restoreLocationOnFinish();
    useVault.setState({ session: testSession() });
    window.history.replaceState(window.history.state, "", path);
    renderWithQuery(createElement(DialogFromLocation));
    expect(location.hash).toBe("");
    expect(useVault.getState().error).toBe("端末の承認リンクが不正です");
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("still opens workspace invitations in the workspace confirmation dialog", async () => {
  restoreLocationOnFinish();
  const invitation = `${crypto.randomUUID()}.${"a".repeat(43)}.${"b".repeat(43)}`;
  window.history.replaceState(window.history.state, "", `/#invite=${invitation}`);
  useVault.setState({ session: testSession() });
  renderWithQuery(createElement(DialogFromLocation));
  expect(location.hash).toBe("");
  await expect.element(page.getByRole("dialog", { name: "ワークスペースへの招待" })).toBeVisible();
  expect(fetch).not.toHaveBeenCalled();
});

it("approves only the pending browser whose full request was entered, even when names and prefixes match", async () => {
  const first = await enrolledDevice("pending", "aaaaaaaa-aaaa-4aaa-8aaa-000000000001");
  const second = await enrolledDevice("pending", "aaaaaaaa-aaaa-4aaa-8aaa-000000000002");
  const current = await enrolledDevice("approved");
  const session = await openSyncedApprover(current.id);
  fetch.mockImplementation(createApproveSecondDeviceFetch(current, first, second));
  mount();
  const approveFirst = page.getByRole("button", { name: "承認", exact: true }).nth(0);
  const approveSecond = page.getByRole("button", { name: "承認", exact: true }).nth(1);
  await expect.element(approveFirst).toBeDisabled();
  await expect.element(approveSecond).toBeDisabled();
  const firstRequest = formatApprovalRequest(
    approvalRequest({ userId: session.userId, deviceId: first.id }, first.keyFingerprint),
  );
  const secondRequest = formatApprovalRequest(
    approvalRequest({ userId: session.userId, deviceId: second.id }, second.keyFingerprint),
  );
  const input = page.getByRole("textbox", { name: "承認リクエスト", exact: true });
  await input.fill(firstRequest.slice(0, -1));
  await expect.element(approveFirst).toBeDisabled();
  await expect.element(approveSecond).toBeDisabled();
  await input.fill(firstRequest);
  await expect.element(approveFirst).toBeEnabled();
  await expect.element(approveSecond).toBeDisabled();
  await input.fill(secondRequest);
  await expect.element(approveFirst).toBeDisabled();
  await expect.element(approveSecond).toBeEnabled();
  await approveSecond.click();
  await expect.element(page.getByText("端末を更新しました", { exact: true })).toBeVisible();
  const confirmation = page.getByRole("textbox", { name: "承認確認情報", exact: true });
  await expect.element(confirmation).toBeVisible();
  expect(textareaValue(confirmation.element())).toMatch(/^.+\..+\..+\..+$/);
  await expect.element(input).toHaveValue("");
  await expect.element(approveFirst).toBeDisabled();
  expect(fetch.mock.calls.map(([url]) => url)).toStrictEqual([
    "/api/devices",
    "/api/sessions",
    "/api/sessions/events",
    "/api/auth/reauth/options",
    "/api/auth/reauth/verify",
    `/api/devices/${second.id}/approve`,
    "/api/devices",
    "/api/sessions",
  ]);
});

it.runIf(PQ_REVIEW)(
  "shows a sign-in reminder only for approved peers without a session",
  async () => {
    const current = device("approved");
    const session = testSession(true, current.id);
    await openAccountStore(session.userId);
    useVault.setState({ session });
    fetch.mockImplementation(
      createRouteJsonFetch({
        "/api/devices": [
          current,
          { ...device("approved"), sessionCount: 0 },
          { ...device("approved"), sessionCount: 1 },
          { ...device("revoked"), sessionCount: 0 },
        ],
        "/api/sessions": [],
        "/api/sessions/events": [],
      }),
    );
    mount();
    await expect.element(page.getByText(/再ログインが必要 · 最終認証/)).toBeVisible();
    expect(page.getByText(/最終認証/).all()).toHaveLength(2);
  },
);

it("loads approved devices and sessions without refetching on unrelated vault changes", async () => {
  fetch
    .mockResolvedValueOnce(
      Response.json([device("approved"), device("pending"), device("revoked")]),
    )
    .mockResolvedValueOnce(Response.json([managedSession(), managedSession(undefined, false)]))
    .mockResolvedValueOnce(Response.json([]));
  const session = testSession();
  await openAccountStore(session.userId);
  useVault.setState({ session });
  mount();
  await expect.element(page.getByText("有効なセッション 2件")).toBeVisible();
  await expect.element(page.getByText("approved device", { exact: true })).toBeVisible();
  await expect.element(page.getByText("pending device", { exact: true })).toBeVisible();
  await expect.element(page.getByText("revoked device", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "承認", exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "失効", exact: true })).toBeVisible();
  flushSync(() => useVault.setState({ syncStatus: "同期済み", pending: 3 }));
  expect(fetch.mock.calls.map(([url]) => url)).toStrictEqual([
    "/api/devices",
    "/api/sessions",
    "/api/sessions/events",
  ]);
});

it("disables conflicting sync actions until the current session action finishes", async () => {
  const current = device("approved");
  const session = testSession(true, current.id);
  await openAccountStore(session.userId);
  registerAccount(session.userId, "cloud", true);
  useVault.setState({ session, accountKind: "cloud" });
  const logoutResponse = Promise.withResolvers<Response>();
  onTestFinished(() => logoutResponse.resolve(Response.json({ ok: true })));
  fetch.mockImplementation(createLogoutPendingFetch(current, logoutResponse));
  const close = vi.fn();
  renderWithQuery(createElement(DeviceSettings, { close }));
  await expect.element(page.getByText("有効なセッション 1件")).toBeVisible();
  const stop = page.getByRole("button", { name: "クラウド同期を停止", exact: true });
  const sync = page.getByRole("button", { name: "今すぐ同期", exact: true });
  await expect.element(stop).toBeEnabled();
  await expect.element(sync).toBeEnabled();
  await stop.click();
  await vi.waitFor(() => expect(fetch.mock.calls.map(([url]) => url)).toContain("/api/logout"));
  await expect.element(stop).toBeDisabled();
  await expect.element(sync).toBeDisabled();
  expect(useVault.getState().session).toStrictEqual(session);
  expect(close).not.toHaveBeenCalled();
  logoutResponse.resolve(Response.json({ ok: true }));
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(useVault.getState().session).toBeNull();
  await expect
    .element(page.getByRole("button", { name: "クラウド同期に再接続", exact: true }))
    .toBeEnabled();
});

it("lets a pending device stop cloud sync and return to reconnect or account switch choices", async () => {
  const session = testSession(false);
  useVault.setState({ session, accountKind: "cloud" });
  fetch.mockResolvedValue(Response.json({ ok: true }));
  mount();
  await page.getByRole("button", { name: "クラウド同期を停止", exact: true }).click();
  await expect
    .element(page.getByRole("button", { name: "クラウド同期に再接続", exact: true }))
    .toBeVisible();
  await expect
    .element(
      page.getByRole("button", { name: "ログアウト（別アカウントへ切り替え）", exact: true }),
    )
    .toBeVisible();
  expect(useVault.getState()).toMatchObject({ session: null });
  expect(fetch.mock.calls.map(([url]) => url)).toStrictEqual(["/api/logout"]);
});

it("ends the current browser's revoked session without refetching protected data or reporting an error", async () => {
  const current = device("approved");
  const session = testSession(true, current.id);
  await openAccountStore(session.userId);
  registerAccount(session.userId, "cloud", true);
  useVault.setState({ session, accountKind: "cloud" });
  fetch.mockImplementation(
    createRouteJsonFetch(
      {
        "/api/devices": [current, device("approved")],
        "/api/sessions": [],
        "/api/sessions/events": [],
      },
      { challenge: "challenge", deviceId: current.id, ok: true },
    ),
  );
  const close = vi.fn();
  renderWithQuery(createElement(DeviceSettings, { close }));
  await expect.element(page.getByText(/この端末 ·/)).toBeVisible();
  await page.getByRole("button", { name: "失効", exact: true }).nth(0).click();
  await expect
    .element(page.getByRole("button", { name: "クラウド同期に再接続", exact: true }))
    .toBeVisible();
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(useVault.getState()).toMatchObject({
    session: null,
    error: "",
  });
  expect(fetch.mock.calls.map(([url]) => url)).toStrictEqual([
    "/api/devices",
    "/api/sessions",
    "/api/sessions/events",
    "/api/auth/reauth/options",
    "/api/auth/reauth/verify",
    `/api/devices/${current.id}/revoke`,
    "/api/logout",
  ]);
});

it.for([
  { reason: "unmount", trigger: () => flushSync(() => root.render(null)) },
  {
    reason: "unapproved",
    trigger: () => flushSync(() => useVault.setState({ session: testSession(false) })),
  },
])("cancels pending requests after $reason without showing an error", async ({ trigger }) => {
  let signal: AbortSignal | null | undefined;
  let cancelled = false;
  fetch.mockImplementationOnce((_url, options) => {
    signal = options?.signal;
    return new Promise((_resolve, reject) => {
      signal?.addEventListener(
        "abort",
        () => {
          cancelled = true;
          reject(signal?.reason);
        },
        { once: true },
      );
    });
  });
  const session = testSession();
  await openAccountStore(session.userId);
  useVault.setState({ session });
  mount();
  trigger();
  expect(signal?.aborted).toBe(true);
  expect(cancelled).toBe(true);
  // Let the rejected request and its error handler finish before inspecting shared state.
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(useVault.getState().error).toBe("");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("reports a failed device request without requesting sessions or showing partial data", async () => {
  fetch.mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 500 }));
  const session = testSession();
  await openAccountStore(session.userId);
  useVault.setState({ session });
  mount();
  await vi.waitFor(() => expect(useVault.getState().error).toContain("500"));
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("does not report synchronization success while offline", async () => {
  fetch.mockImplementation(async () => Response.json([]));
  const session = testSession();
  await openAccountStore(session.userId);
  useVault.setState({ session });
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  mount();
  await page.getByRole("button", { name: "今すぐ同期", exact: true }).click();
  await expect.poll(() => useVault.getState().error).toContain("オフライン");
  await expect
    .element(page.getByText("同期を実行しました", { exact: true }))
    .not.toBeInTheDocument();
});

it("loads registered passkeys on demand and retries after a failure", async () => {
  const current = device("approved");
  useVault.setState({ session: testSession(true, current.id) });
  fetch.mockImplementation(createPasskeyRetryFetch(current));
  mount();
  await page.getByText("パスキーを管理", { exact: true }).click();
  await page.getByRole("button", { name: "登録済みパスキーを表示", exact: true }).click();
  await vi.waitFor(() => expect(useVault.getState().error).toContain("500"));
  useVault.setState({ error: "" });
  await page.getByRole("button", { name: "登録済みパスキーを表示", exact: true }).click();
  await expect
    .element(page.getByText("rimary-1 · オフライン解除に対応", { exact: false }))
    .toBeVisible();
  await expect.element(page.getByText("-spare-2 · ログイン用", { exact: false })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "パスキーを失効" }).nth(0)).toBeEnabled();
  await expect.element(page.getByRole("button", { name: "パスキーを失効" }).nth(1)).toBeEnabled();
});

it("locks an open vault and clears plaintext UI when revoking the current device", async () => {
  const currentId = crypto.randomUUID();
  await openSyncedApprover(currentId);
  useVault.setState({
    items: [
      {
        id: crypto.randomUUID(),
        kind: "notes",
        title: "機密メモ",
        icon: "📝",
        tags: [],
        favorite: false,
        locked: false,
        parentId: null,
        order: 0,
        blocks: [],
      },
    ],
  });
  const current = await enrolledDevice("approved", currentId);
  const peer = await enrolledDevice("approved");
  fetch.mockImplementation(
    createRouteJsonFetch({
      "/api/devices": [current, peer],
      "/api/sessions/events": [],
      "/api/sessions": [managedSession(), managedSession(undefined, false)],
      "/api/auth/reauth/options": { challenge: "challenge", deviceId: currentId },
    }),
  );
  const close = vi.fn();
  renderWithQuery(createElement(DeviceSettings, { close }));
  await expect.element(page.getByText(/この端末 ·/)).toBeVisible();
  await page.getByRole("button", { name: "失効", exact: true }).nth(0).click();
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(useVault.getState()).toMatchObject({
    phase: "locked",
    items: [],
    session: null,
    error: "",
  });
  expect(useVault.getState().approvalNotice).toContain(
    "この端末は失効されたため保管庫をロックしました",
  );
});

it("distinguishes sync stop, all-device stop, and account-switching logout while showing preserved unsynced changes", async () => {
  const current = device("approved");
  const session = testSession(true, current.id);
  await openAccountStore(session.userId);
  registerAccount(session.userId, "cloud", true);
  useVault.setState({ session, accountKind: "cloud", pending: 2 });
  fetch
    .mockResolvedValueOnce(Response.json([current]))
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json([]));
  mount();
  await expect
    .element(page.getByText(/未同期の変更（2件）はこの端末に保存されています/))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "クラウド同期を停止", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "全端末の同期を停止", exact: true }))
    .not.toBeInTheDocument();
  await page.getByText("全端末のセッション", { exact: true }).click();
  await expect
    .element(page.getByRole("button", { name: "全端末の同期を停止", exact: true }))
    .toBeVisible();
  await expect
    .element(
      page.getByRole("button", { name: "ログアウト（別アカウントへ切り替え）", exact: true }),
    )
    .toBeVisible();
  await expect
    .element(page.getByText(/暗号化データ・未同期の変更・端末の承認はアカウント別に保持/))
    .toBeVisible();
});

it("offers local-account switching instead of cloud login when viewing local-only device settings", async () => {
  const created = await setupSyncedVault(generateRecoveryKey());
  created.vakBytes.fill(0);
  created.keys.clear();
  const store = await openAccountStore(created.bundle.id);
  registerAccount(created.bundle.id, "local", true);
  await store.meta.put({ key: "bundle", value: created.bundle });
  useVault.setState({ accountId: created.bundle.id, accountKind: "local", bundle: created.bundle });
  const close = vi.fn();
  renderWithQuery(createElement(DeviceSettings, { close }));
  await expect
    .element(page.getByRole("button", { name: "別のアカウントでログイン", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "クラウド同期に再接続", exact: true }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: "別のアカウントでログイン", exact: true }).click();
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(useVault.getState()).toMatchObject({ phase: "setup", accountId: undefined });
});

it("retries security history and ends only the selected session on the same device", async () => {
  const current = await enrolledDevice("approved");
  const session = await openSyncedApprover(current.id);
  const own = managedSession(current.id);
  const target = managedSession(current.id, false);
  const securityFetch = createSecurityHistoryFetch(current, own, target);
  fetch.mockImplementation(securityFetch.handler);
  mount();
  const retry = page.getByRole("button", { name: "再試行", exact: true });
  await expect.element(retry).toBeVisible();
  securityFetch.setOnline();
  await retry.click();
  await expect.element(page.getByText("復旧操作", { exact: true })).toBeVisible();
  await page.getByText("全端末のセッション", { exact: true }).click();
  await page.getByRole("button", { name: "終了", exact: true }).click();
  await expect.element(page.getByText("有効なセッション 1件")).toBeVisible();
  expect(fetch.mock.calls.map(([url]) => url)).toContain("/api/auth/reauth/verify");
  expect(useVault.getState().session).toStrictEqual(session);
});

it("enables and disables push on this approved device only after a user gesture", async () => {
  const session = testSession();
  await openAccountStore(session.userId);
  useVault.setState({ session });
  const requestPermission = vi
    .fn()
    .mockResolvedValueOnce("denied")
    .mockResolvedValueOnce("granted");
  vi.stubGlobal("Notification", { requestPermission });
  const endpoint = "https://fcm.googleapis.com/fcm/send/example";
  const keys = { p256dh: "public", auth: "secret" };
  const unsubscribe = vi.fn(async () => true);
  const subscription = { endpoint, toJSON: () => ({ keys }), unsubscribe };
  const subscribe = vi.fn(async () => subscription);
  const pushManager = {
    getSubscription: vi.fn().mockResolvedValueOnce(null).mockResolvedValue(subscription),
    subscribe,
  };
  const original = navigator.serviceWorker;
  onTestFinished(() => {
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: original });
  });
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { getRegistration: async () => ({ active: {}, pushManager }) },
  });
  const save = vi.fn(() => Response.json({ ok: true }));
  const remove = vi.fn(() => Response.json({ ok: true }));
  fetch.mockImplementation(
    routeFetch({
      "/api/devices": () => Response.json([]),
      "/api/sessions": () => Response.json([]),
      "/api/sessions/events": () => Response.json([]),
      "GET /api/push": () => Response.json({ publicKey: "AQID", endpoint: null }),
      "PUT /api/push": save,
      "DELETE /api/push": remove,
    }),
  );
  mount();
  const enable = page.getByRole("button", { name: "プッシュ通知を有効にする" });
  await expect.element(enable).toBeEnabled();
  expect(requestPermission).not.toHaveBeenCalled();
  await enable.click();
  await expect.element(page.getByText("ブラウザーの設定で通知を許可してください。")).toBeVisible();
  expect(subscribe).not.toHaveBeenCalled();
  await enable.click();
  const disable = page.getByRole("button", { name: "プッシュ通知を無効にする" });
  await expect.element(disable).toBeEnabled();
  expect(subscribe).toHaveBeenCalledExactlyOnceWith({
    userVisibleOnly: true,
    applicationServerKey: new Uint8Array([1, 2, 3]),
  });
  expect(save).toHaveBeenCalledExactlyOnceWith(
    "/api/push",
    expect.objectContaining({ body: JSON.stringify({ endpoint, ...keys }) }),
  );
  await disable.click();
  await expect.element(enable).toBeEnabled();
  expect(remove).toHaveBeenCalledTimes(1);
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});

it("explains how to enable push from a non-standalone iOS Safari tab", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
    "Mozilla/5.0 (iPhone) Version/18.0 Mobile Safari/604.1",
  );
  vi.stubGlobal("PushManager", undefined);
  const session = testSession();
  await openAccountStore(session.userId);
  useVault.setState({ session });
  fetch.mockImplementation(async () => Response.json([]));
  mount();
  await expect
    .element(page.getByRole("button", { name: "プッシュ通知を有効にする" }))
    .toBeDisabled();
  await expect
    .element(page.getByText("通知を受け取るには「ホーム画面に追加」してアプリを開いてください。"))
    .toBeVisible();
});
