import { testSession } from "../../../../tests/fixtures/session";
import { createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { page } from "vite-plus/test/browser";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { generateDeviceKeyPair, generateRecoveryKey, setupSyncedVault } from "@veylo/crypto";
import { formatVerificationCode } from "@veylo/shared";
import DeviceSettings, { DeviceApprovalDialog } from "./devices.client";
import Gate from "./gate.client";
import { createQueryClient } from "./query-client";
import { db, useVault } from "../application/vault.client";
import { useAppLink } from "./use-app-link";

vi.mock("@simplewebauthn/browser", () => ({
  startAuthentication: vi.fn(async () => ({
    id: "authentication-response",
    clientExtensionResults: {},
  })),
  startRegistration: vi.fn(async () => ({
    id: "registration-response",
    clientExtensionResults: {},
  })),
}));

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;
const fetch = vi.fn<typeof globalThis.fetch>();

beforeEach(async () => {
  await db.open();
  useVault.setState(useVault.getInitialState(), true);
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
  useVault.setState(useVault.getInitialState(), true);
  await db.delete();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const renderWithQuery = (element: ReactElement) =>
  flushSync(() =>
    root.render(createElement(QueryClientProvider, { client: queryClient }, element)),
  );

function DialogFromLocation() {
  const { link, dismiss } = useAppLink();
  if (!link || link.kind !== "device-approval") return null;
  return createElement(DeviceApprovalDialog, {
    id: link.deviceId,
    fingerprint: link.fingerprint,
    close: dismiss,
    devices: dismiss,
  });
}

it("surfaces existing-account login cleanly at top level on new setup gate", async () => {
  renderWithQuery(createElement(Gate, { onCreated: vi.fn(), onRestore: vi.fn(), showError: true }));
  await expect
    .element(page.getByRole("button", { name: "既存アカウントでログイン", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "新しく始める", exact: true }))
    .toBeVisible();
});

it("displays verification code and full approval link on pending devices and supports 2FA recovery", async () => {
  const recovery = generateRecoveryKey();
  const synced = await setupSyncedVault(recovery);
  const deviceId = crypto.randomUUID();
  const pair = await generateDeviceKeyPair(deviceId);
  const code = formatVerificationCode(pair.fingerprint);
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  useVault.setState({
    session: { ...testSession(false, deviceId), userId: synced.bundle.id, hasRecoveryKey: true },
    deviceFingerprint: pair.fingerprint,
  });
  let approved = false;
  fetch.mockImplementation(async (url) => {
    if (url === "/api/devices/recover/options") return Response.json({ challenge: "c", deviceId });
    if (url === "/api/devices/recover/verify") {
      approved = true;
      return Response.json({ approved: true, revokedOtherDevices: true });
    }
    if (url === "/api/me")
      return Response.json({
        userId: synced.bundle.id,
        deviceId,
        approved,
        hasRecoveryKey: true,
      });
    if (url === "/api/keys") return Response.json({ bundle: synced.bundle, version: 1 });
    if (url === "/api/workspaces") return Response.json([]);
    if (url === "/api/devices/grant/self") return Response.json({ ok: true });
    return Response.json({ events: [], cursor: 0, more: false });
  });

  renderWithQuery(createElement(DeviceSettings, { close: vi.fn() }));
  await expect.element(page.getByLabelText("確認コード")).toHaveValue(code);
  await page.getByRole("button", { name: "承認リンクをコピー" }).click();
  expect(writeText).toHaveBeenCalledExactlyOnceWith(
    `${location.origin}/#approve-device=${deviceId}.${pair.fingerprint}`,
  );
  await page.getByText("承認済み端末が使えない場合", { exact: true }).click();
  await page.getByLabelText("復旧キー", { exact: true }).fill(recovery);
  await page.getByRole("button", { name: "復旧キーでこの端末を承認", exact: true }).click();
  await expect.poll(() => useVault.getState().session?.approved).toBe(true);
});

it("pre-fills verification code from #approve-device link and rejects unknown pending devices", async () => {
  const pendingId = crypto.randomUUID();
  const pendingPair = await generateDeviceKeyPair(pendingId);
  const code = formatVerificationCode(pendingPair.fingerprint);
  const originalUrl = location.href;
  useVault.setState({ session: testSession() });
  fetch.mockImplementation(async (url) => {
    if (url === "/api/devices")
      return Response.json([
        {
          id: pendingId,
          name: "Unknown PC",
          status: "pending",
          createdAt: 1,
          lastSeenAt: 1,
          signPublicKey: pendingPair.signPublicKey,
          encryptPublicKey: pendingPair.encryptPublicKey,
          keyFingerprint: pendingPair.fingerprint,
        },
      ]);
    if (url === "/api/auth/reauth/options")
      return Response.json({ challenge: "ch", deviceId: crypto.randomUUID() });
    return Response.json({ ok: true });
  });
  window.history.replaceState(
    window.history.state,
    "",
    `/#approve-device=${pendingId}.${pendingPair.fingerprint}`,
  );
  try {
    renderWithQuery(createElement(DialogFromLocation));
    await expect.element(page.getByLabelText("確認コード")).toHaveValue(code);
    await page.getByRole("button", { name: "拒否", exact: true }).click();
    await expect.element(page.getByText("端末の承認を拒否しました", { exact: true })).toBeVisible();
    expect(fetch.mock.calls.some(([u]) => u === `/api/devices/${pendingId}/reject`)).toBe(true);
  } finally {
    window.history.replaceState(window.history.state, "", originalUrl);
  }
});

it("renders deviceType badges and lets unlocked synced users revoke any passkey when >= 2 remain", async () => {
  const currentId = crypto.randomUUID();
  useVault.setState({ session: testSession(true, currentId) });
  fetch.mockImplementation(async (url) => {
    if (url === "/api/devices")
      return Response.json([
        { id: currentId, name: "Current", status: "approved", createdAt: 1, lastSeenAt: 1 },
      ]);
    if (url === "/api/sessions") return Response.json([{}]);
    return Response.json([
      {
        id: "cred-1",
        name: "MacBook",
        unlocks: true,
        deviceType: "multiDevice",
        backedUp: true,
      },
      {
        id: "cred-2",
        name: "SecurityKey",
        unlocks: false,
        deviceType: "singleDevice",
        backedUp: false,
      },
    ]);
  });
  renderWithQuery(createElement(DeviceSettings, { close: vi.fn() }));
  await page.getByText("パスキーを管理", { exact: true }).click();
  await page.getByRole("button", { name: "パスキーの一覧を表示", exact: true }).click();
  await expect.element(page.getByText("MacBook · 保管庫を開けます · 同期型")).toBeVisible();
  await expect.element(page.getByText("SecurityKey · ログイン用 · 端末固有")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "パスキーを失効" }).nth(0)).toBeEnabled();
});
