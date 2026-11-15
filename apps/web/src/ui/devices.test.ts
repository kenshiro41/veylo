import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { page } from "vitest/browser";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DeviceSettings from "./devices.client";
import { useVault } from "../application/vault.client";

vi.mock("@simplewebauthn/browser", () => ({
  startAuthentication: vi.fn(async () => ({ id: "authentication-response" })),
}));

let root: Root;
let container: HTMLDivElement;
const fetch = vi.fn<typeof globalThis.fetch>();
beforeEach(() => {
  useVault.setState(useVault.getInitialState(), true);
  fetch.mockReset();
  vi.stubGlobal("fetch", fetch);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  useVault.setState(useVault.getInitialState(), true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const mount = () => flushSync(() => root.render(createElement(DeviceSettings, { close: vi.fn() })));
const device = (status: "pending" | "approved" | "revoked") => ({
  id: crypto.randomUUID(),
  name: `${status} device`,
  status,
  createdAt: 0,
  lastSeenAt: 0,
});

it("requests no device data before login and device approval", async () => {
  mount();
  await expect.element(page.getByRole("button", { name: "パスキーを登録して同期" })).toBeVisible();
  flushSync(() => useVault.setState({ cloud: true }));
  await expect.element(page.getByRole("button", { name: "承認状態を確認" })).toBeVisible();
  expect(fetch).not.toHaveBeenCalled();
});

it("loads approved devices and sessions without refetching on unrelated vault changes", async () => {
  fetch
    .mockResolvedValueOnce(
      Response.json([device("approved"), device("pending"), device("revoked")]),
    )
    .mockResolvedValueOnce(Response.json([{}, {}]));
  useVault.setState({ cloud: true, approved: true });
  mount();
  await expect.element(page.getByText("2個の有効なセッション")).toBeVisible();
  await expect.element(page.getByText("approved device", { exact: true })).toBeVisible();
  await expect.element(page.getByText("pending device", { exact: true })).toBeVisible();
  await expect.element(page.getByText("revoked device", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "承認", exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "失効", exact: true })).toBeVisible();
  flushSync(() => useVault.setState({ syncStatus: "同期済み", pending: 3 }));
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/devices", "/api/sessions"]);
});

it("lets a pending device leave its session and return to the login choices", async () => {
  useVault.setState({ cloud: true, approved: false });
  fetch.mockResolvedValue(Response.json({ ok: true }));
  mount();
  await page.getByRole("button", { name: "セッションを終了", exact: true }).click();
  await expect.element(page.getByRole("button", { name: "パスキーでログイン", exact: true })).toBeVisible();
  expect(useVault.getState()).toMatchObject({ cloud: false, approved: false });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/logout"]);
});

it("ends the current browser's revoked session without refetching protected data or reporting an error", async () => {
  const current = device("approved");
  useVault.setState({ cloud: true, approved: true, deviceId: current.id });
  fetch.mockImplementation(async (url) => {
    if (url === "/api/devices") return Response.json([current, device("approved")]);
    if (url === "/api/sessions") return Response.json([{}]);
    return Response.json({ challenge: "challenge", ok: true });
  });
  mount();
  await expect.element(page.getByText(/この端末 ·/)).toBeVisible();
  await page.getByRole("button", { name: "失効", exact: true }).nth(0).click();
  await expect.element(page.getByRole("button", { name: "パスキーでログイン", exact: true })).toBeVisible();
  expect(useVault.getState()).toMatchObject({ cloud: false, approved: false, error: "", deviceId: undefined });
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    "/api/devices", "/api/sessions", "/api/auth/reauth/options", "/api/auth/reauth/verify",
    `/api/devices/${current.id}/revoke`, "/api/logout",
  ]);
});

it.each(["unmount", "unapproved"])(
  "cancels pending requests after %s without showing an error",
  async (reason) => {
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
    useVault.setState({ cloud: true, approved: true });
    mount();
    if (reason === "unmount") flushSync(() => root.render(null));
    else flushSync(() => useVault.setState({ approved: false }));
    expect(signal?.aborted).toBe(true);
    expect(cancelled).toBe(true);
    // Let the rejected request and its error handler finish before inspecting shared state.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useVault.getState().error).toBe("");
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

it("reports a failed device request without requesting sessions or showing partial data", async () => {
  fetch.mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 500 }));
  useVault.setState({ cloud: true, approved: true });
  mount();
  await vi.waitFor(() => expect(useVault.getState().error).toContain("500"));
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("does not report synchronization success while offline", async () => {
  fetch.mockImplementation(async () => Response.json([]));
  useVault.setState({ cloud: true, approved: true });
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  mount();
  await page.getByRole("button", { name: "今すぐ同期", exact: true }).click();
  await expect.poll(() => useVault.getState().error).toContain("オフライン");
  await expect
    .element(page.getByText("同期を実行しました", { exact: true }))
    .not.toBeInTheDocument();
});
