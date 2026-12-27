import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, assert, beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import {
  formatApprovalRequest,
  prepareApprovalRequest,
} from "@/application/devices/device-trust.client";
import { runtime } from "@/application/vault-runtime.client";
import { openAccountStore, useVault } from "@/application/vault.client";
import Gate from "@/ui/account/gate.client";
import {
  DeviceApprovalBanner,
  DeviceApprovalDialog,
  PendingApprovalModal,
} from "@/ui/devices/device-approval.client";
import DeviceSettings from "@/ui/devices/devices.client";
import { useAppLink } from "@/ui/hooks/use-app-link";
import { createQueryClient } from "@/ui/query-client";
import { CompromiseSettings } from "@/ui/settings/compromise-settings.client";
import {
  generateDeviceKeyPair,
  generateRecoveryKey,
  setupVault,
  setupSyncedVault,
} from "@veylo/crypto";
import type { KeyBundle } from "@veylo/shared";
import { deleteAllAccountStores, registerAccount } from "@veylo/storage";
import { testSession } from "../../../../../tests/fixtures/session";
import { disposeTestVault } from "../../../../../tests/fixtures/vault-runtime";

const recoveryAction = vi.hoisted(() => ({ task: undefined as Promise<void> | undefined }));

vi.mock(import("@/application/vault.client"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    recoverDevice: (...args: Parameters<typeof actual.recoverDevice>) => {
      const task = actual.recoverDevice(...args);
      recoveryAction.task = task;
      return task;
    },
  };
});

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
  recoveryAction.task = undefined;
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
  try {
    flushSync(() => root.unmount());
    queryClient.clear();
    try {
      await recoveryAction.task;
    } finally {
      await disposeTestVault();
    }
  } finally {
    container.remove();
    useVault.reset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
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
    request: link.request,
    close: dismiss,
    devices: dismiss,
  });
}

function createRecoveryFetch(syncedBundle: KeyBundle, deviceId: string) {
  let approved = false;
  return async (url: string | URL | Request) => {
    if (url === "/api/devices/recover/options") return Response.json({ challenge: "c", deviceId });
    if (url === "/api/devices/recover/verify") {
      approved = true;
      return Response.json({ approved: true, revokedOtherDevices: true });
    }
    if (url === "/api/me") {
      return Response.json({
        userId: syncedBundle.id,
        deviceId,
        approved,
        hasRecoveryKey: true,
      });
    }
    if (url === "/api/keys") return Response.json({ bundle: syncedBundle, version: 1 });
    if (url === "/api/workspaces") return Response.json([]);
    if (url === "/api/devices/grant/self") return Response.json({ ok: true });
    return Response.json({ events: [], cursor: 0, more: false });
  };
}

function createRouteJsonFetch(routes: Record<string, unknown>, fallback: unknown = { ok: true }) {
  return async (url: string | URL | Request) => {
    const key = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
    return Response.json(key in routes ? routes[key] : fallback);
  };
}

it("surfaces existing-account login cleanly at top level on new setup gate", async () => {
  renderWithQuery(createElement(Gate, { onRestore: vi.fn(), showError: true }));
  await expect
    .element(page.getByRole("button", { name: "パスキーで開く", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "新しく始める", exact: true }))
    .toBeVisible();
});

it("displays a full approval link on pending devices and supports 2FA recovery", async () => {
  const recovery = generateRecoveryKey();
  const synced = await setupSyncedVault(recovery);
  const deviceId = crypto.randomUUID();
  const pair = await generateDeviceKeyPair(deviceId);
  const session = {
    ...testSession(false, deviceId),
    userId: synced.bundle.id,
    hasRecoveryKey: true,
  };
  const request = await prepareApprovalRequest(
    await openAccountStore(synced.bundle.id),
    session,
    pair,
  );
  assert(request);
  registerAccount(synced.bundle.id, "cloud", true);
  await (await openAccountStore(synced.bundle.id)).meta.put({ key: "deviceIdentity", value: pair });
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  useVault.setState({ session, approvalRequest: request });
  fetch.mockImplementation(createRecoveryFetch(synced.bundle, deviceId));

  renderWithQuery(createElement(DeviceSettings, { close: vi.fn() }));
  await page.getByText("手動で承認する", { exact: true }).click();
  await page.getByRole("button", { name: "承認リンクをコピー", exact: true }).click();
  expect(writeText).toHaveBeenCalledExactlyOnceWith(
    `${location.origin}/#approve-device=${formatApprovalRequest(request)}`,
  );
  await page.getByText("承認済み端末が使えない場合", { exact: true }).click();
  await page.getByLabelText("復旧キー", { exact: true }).fill(recovery);
  const recover = page.getByRole("button", { name: "復旧キーでこの端末を承認", exact: true });
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  window.dispatchEvent(new Event("offline"));
  await expect.element(recover).toBeDisabled();
  await expect.element(page.getByText(/この端末を復旧するにはインターネット接続/)).toBeVisible();
  expect(fetch.mock.calls.some(([path]) => path === "/api/devices/recover/options")).toBe(false);
  online.mockReturnValue(true);
  window.dispatchEvent(new Event("online"));
  await recover.click();
  expect(recoveryAction.task).toBeDefined();
  await recoveryAction.task;
  await runtime.syncDone;
  expect(useVault.getState().session?.approved).toBe(true);
  expect(useVault.getState().phase).toBe("open");
});

it("reads the full approval request from a link and supports rejection", async () => {
  const pendingId = crypto.randomUUID();
  const pendingPair = await generateDeviceKeyPair(pendingId);
  const session = testSession();
  const request = formatApprovalRequest({
    userId: session.userId,
    deviceId: pendingId,
    fingerprint: pendingPair.fingerprint,
    nonce: "B".repeat(43),
  });
  const originalUrl = location.href;
  await openAccountStore(session.userId);
  useVault.setState({ session });
  fetch.mockImplementation(
    createRouteJsonFetch({
      "/api/devices": [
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
      ],
      "/api/auth/reauth/options": { challenge: "ch", deviceId: crypto.randomUUID() },
    }),
  );
  window.history.replaceState(window.history.state, "", `/#approve-device=${request}`);
  onTestFinished(() => window.history.replaceState(window.history.state, "", originalUrl));
  renderWithQuery(createElement(DialogFromLocation));
  await expect.element(page.getByText("Unknown PC", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "この端末を承認", exact: true }))
    .toBeEnabled();
  await page.getByRole("button", { name: "拒否", exact: true }).click();
  await expect.element(page.getByText("端末の承認を拒否しました", { exact: true })).toBeVisible();
  expect(fetch.mock.calls.some(([u]) => u === `/api/devices/${pendingId}/reject`)).toBe(true);
});

it("renders deviceType badges and lets unlocked synced users revoke any passkey when >= 2 remain", async () => {
  const currentId = crypto.randomUUID();
  useVault.setState({ session: testSession(true, currentId) });
  fetch.mockImplementation(
    createRouteJsonFetch(
      {
        "/api/devices": [
          { id: currentId, name: "Current", status: "approved", createdAt: 1, lastSeenAt: 1 },
        ],
        "/api/sessions": [],
        "/api/sessions/events": [],
      },
      [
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
      ],
    ),
  );
  renderWithQuery(createElement(DeviceSettings, { close: vi.fn() }));
  await page.getByText("パスキーを管理", { exact: true }).click();
  await page.getByRole("button", { name: "登録済みパスキーを表示", exact: true }).click();
  await expect.element(page.getByText("MacBook · オフライン解除に対応 · 同期型")).toBeVisible();
  await expect.element(page.getByText("SecurityKey · ログイン用 · 端末固有")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "パスキーを失効" }).nth(0)).toBeEnabled();
});

it("renders the in-app approval banner and clears the request when the selected device changes", async () => {
  const recovery = generateRecoveryKey();
  const synced = await setupSyncedVault(recovery);
  const approverId = crypto.randomUUID();
  const pending1Id = crypto.randomUUID();
  const pending1Pair = await generateDeviceKeyPair(pending1Id);
  const pending2Id = crypto.randomUUID();
  const pending2Pair = await generateDeviceKeyPair(pending2Id);

  const pending1 = {
    id: pending1Id,
    name: "macOS · Safari",
    status: "pending" as const,
    createdAt: 1000,
    lastSeenAt: 1000,
    signPublicKey: pending1Pair.signPublicKey,
    encryptPublicKey: pending1Pair.encryptPublicKey,
    keyFingerprint: pending1Pair.fingerprint,
  };
  const pending2 = {
    id: pending2Id,
    name: "Linux · Firefox",
    status: "pending" as const,
    createdAt: 2000,
    lastSeenAt: 2000,
    signPublicKey: pending2Pair.signPublicKey,
    encryptPublicKey: pending2Pair.encryptPublicKey,
    keyFingerprint: pending2Pair.fingerprint,
  };

  await openAccountStore(synced.bundle.id);
  registerAccount(synced.bundle.id, "cloud", true);
  useVault.setState({
    phase: "open",
    bundle: synced.bundle,
    session: { ...testSession(true, approverId), userId: synced.bundle.id },
  });

  const onReview = vi.fn();
  renderWithQuery(
    createElement(DeviceApprovalBanner, { pendingDevices: [pending1, pending2], onReview }),
  );
  await expect
    .element(page.getByText("新しい端末の承認リクエスト（2件）", { exact: true }))
    .toBeVisible();
  await page.getByRole("button", { name: "確認する", exact: true }).click();
  expect(onReview).toHaveBeenCalledOnce();

  fetch.mockImplementation(createRouteJsonFetch({ "/api/devices": [pending2] }));

  renderWithQuery(
    createElement(PendingApprovalModal, {
      pendingDevices: [pending1, pending2],
      isLoading: false,
      close: vi.fn(),
    }),
  );

  const approveButton = page.getByRole("button", { name: "この端末を承認", exact: true });
  const request = page.getByRole("textbox", { name: "承認リクエスト", exact: true });
  await expect.element(request).toHaveValue("");
  await expect.element(approveButton).toBeDisabled();

  await request.fill(
    formatApprovalRequest({
      userId: synced.bundle.id,
      deviceId: pending1Id,
      fingerprint: pending1Pair.fingerprint,
      nonce: "B".repeat(43),
    }),
  );
  await expect.element(approveButton).toBeEnabled();

  const picker = page.getByRole("group", { name: "承認待ちの端末" });
  const first = picker.getByRole("radio", { name: /macOS · Safari/ });
  const second = picker.getByRole("radio", { name: /Linux · Firefox/ });
  await expect.element(first).toBeChecked();
  await expect.element(second).not.toBeChecked();
  await first.click();
  await expect.element(request).not.toHaveValue("");
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(second).toHaveFocus();
  await expect.element(second).toBeChecked();
  await expect.element(first).not.toBeChecked();
  await expect.element(request).toHaveValue("");
  await expect.element(approveButton).toBeDisabled();

  await first.click();
  await second.click();
  await expect.element(second).toBeChecked();
  expect(fetch).not.toHaveBeenCalled();

  await request.fill(
    formatApprovalRequest({
      userId: synced.bundle.id,
      deviceId: pending1Id,
      fingerprint: pending1Pair.fingerprint,
      nonce: "B".repeat(43),
    }),
  );
  await approveButton.click();
  await expect
    .element(page.getByText("承認リクエストがこのアカウントまたは端末と一致しません").first())
    .toBeVisible();
  expect(fetch).not.toHaveBeenCalled();

  const rotatedPair = await generateDeviceKeyPair(pending2Id);
  const rotated = {
    ...pending2,
    signPublicKey: rotatedPair.signPublicKey,
    encryptPublicKey: rotatedPair.encryptPublicKey,
    keyFingerprint: rotatedPair.fingerprint,
  };
  renderWithQuery(
    createElement(PendingApprovalModal, {
      pendingDevices: [pending1, rotated],
      isLoading: false,
      close: vi.fn(),
    }),
  );
  await expect.element(second).toBeChecked();
  await expect.element(request).toHaveValue("");
  await expect.element(approveButton).toBeDisabled();

  // Reject second device -> calls /api/devices/:id/reject after Passkey reauth
  fetch.mockImplementation(
    createRouteJsonFetch({
      "/api/auth/reauth/options": { challenge: "reauth-ch", deviceId: approverId },
      [`/api/devices/${pending2Id}/reject`]: { ok: true },
      "/api/devices": [pending1],
    }),
  );
  await page.getByRole("button", { name: "拒否", exact: true }).click();
  await expect.element(page.getByText("端末の承認を拒否しました", { exact: true })).toBeVisible();
  expect(fetch.mock.calls.some(([u]) => u === `/api/devices/${pending2Id}/reject`)).toBe(true);
  expect(fetch.mock.calls.some(([u]) => u === `/api/devices/${pending1Id}/reject`)).toBe(false);

  renderWithQuery(
    createElement(PendingApprovalModal, {
      pendingDevices: [pending1],
      isLoading: false,
      close: vi.fn(),
    }),
  );
  await expect.element(picker).not.toBeInTheDocument();
  await expect.element(page.getByText(pending1.name, { exact: true })).toBeVisible();
  await expect.element(request).toHaveValue("");

  renderWithQuery(
    createElement(PendingApprovalModal, {
      pendingDevices: [],
      isLoading: false,
      close: vi.fn(),
    }),
  );
  await expect.element(page.getByText("承認待ちの端末はありません。")).toBeVisible();
  await expect.element(approveButton).not.toBeInTheDocument();
});

it("keeps pending device unchanged when Passkey reauthentication is cancelled", async () => {
  const browserAuth = await import("@simplewebauthn/browser");
  const synced = await setupSyncedVault(generateRecoveryKey());
  const pendingId = crypto.randomUUID();
  const pendingPair = await generateDeviceKeyPair(pendingId);
  const approverId = crypto.randomUUID();
  const pending = {
    id: pendingId,
    name: "iPad · Safari",
    status: "pending" as const,
    createdAt: 1000,
    lastSeenAt: 1000,
    signPublicKey: pendingPair.signPublicKey,
    encryptPublicKey: pendingPair.encryptPublicKey,
    keyFingerprint: pendingPair.fingerprint,
  };
  await openAccountStore(synced.bundle.id);
  registerAccount(synced.bundle.id, "cloud", true);
  useVault.setState({
    phase: "open",
    bundle: synced.bundle,
    session: { ...testSession(true, approverId), userId: synced.bundle.id },
  });
  fetch.mockImplementation(
    createRouteJsonFetch({
      "/api/auth/reauth/options": { challenge: "reauth-ch", deviceId: approverId },
    }),
  );
  vi.mocked(browserAuth.startAuthentication).mockRejectedValueOnce(
    new DOMException("User cancelled", "NotAllowedError"),
  );
  renderWithQuery(
    createElement(PendingApprovalModal, {
      pendingDevices: [pending],
      isLoading: false,
      close: vi.fn(),
    }),
  );
  await page.getByRole("textbox", { name: "承認リクエスト", exact: true }).fill(
    formatApprovalRequest({
      userId: synced.bundle.id,
      deviceId: pendingId,
      fingerprint: pendingPair.fingerprint,
      nonce: "B".repeat(43),
    }),
  );
  await page.getByRole("button", { name: "この端末を承認", exact: true }).click();
  await expect
    .element(
      page.getByRole("alert").filter({ hasText: "パスキーの確認が完了しませんでした" }).first(),
    )
    .toHaveTextContent(
      "パスキーの確認が完了しませんでした。パスキーを選び直して再試行してください",
    );
  expect(fetch.mock.calls.some(([u]) => u === `/api/devices/${pendingId}/approve`)).toBe(false);
});

it("blocks approval of unkeyed pending devices and omits legacy sync registration UI", async () => {
  const approverId = crypto.randomUUID();
  const synced = await setupSyncedVault(generateRecoveryKey());
  const unkeyedPending = {
    id: crypto.randomUUID(),
    name: "Legacy Browser",
    status: "pending" as const,
    createdAt: 1000,
    lastSeenAt: 1000,
    signPublicKey: null,
    encryptPublicKey: null,
    keyFingerprint: null,
  };
  await openAccountStore(synced.bundle.id);
  registerAccount(synced.bundle.id, "cloud", true);
  useVault.setState({
    phase: "open",
    bundle: synced.bundle,
    session: { ...testSession(true, approverId), userId: synced.bundle.id },
  });
  renderWithQuery(
    createElement(PendingApprovalModal, {
      pendingDevices: [unkeyedPending],
      isLoading: false,
      close: vi.fn(),
    }),
  );
  await expect
    .element(page.getByText("承認対象端末の公開鍵が登録されていません", { exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "この端末を承認", exact: true }))
    .toBeDisabled();
  await expect.element(page.getByRole("button", { name: "拒否", exact: true })).toBeEnabled();

  const local = await setupVault(generateRecoveryKey());
  local.vakBytes.fill(0);
  useVault.setState({ phase: "open", bundle: local.bundle, session: null, accountId: undefined });
  renderWithQuery(createElement(DeviceSettings, { close: vi.fn() }));
  await expect
    .element(page.getByRole("button", { name: "パスキーを設定して同期", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "従来の方式で同期", exact: true }))
    .not.toBeInTheDocument();
});

it("keeps pending approval screen without rejection notice on valid manual check and shows notice on 401", async () => {
  const pending = testSession(false);
  useVault.setState({ session: pending, phase: "locked" });
  fetch
    .mockResolvedValueOnce(Response.json(pending))
    .mockResolvedValueOnce(Response.json({ error: "SESSION_EXPIRED" }, { status: 401 }));

  renderWithQuery(createElement(Gate, { onRestore: vi.fn(), showError: true }));
  await page.getByText("承認が反映されない場合", { exact: true }).click();
  await page.getByRole("button", { name: "承認状態を確認", exact: true }).click();
  await expect.poll(() => fetch.mock.calls.length).toBe(1);
  await expect
    .element(page.getByRole("heading", { name: "この端末を承認する", exact: true }))
    .toBeVisible();
  await expect.element(page.getByText(/拒否されたか、無効になりました/)).not.toBeInTheDocument();

  await page.getByRole("button", { name: "承認状態を確認", exact: true }).click();
  await expect
    .element(
      page.getByText(
        "この端末の承認リクエストは拒否されたか、無効になりました。もう一度ログインしてください。",
        { exact: true },
      ),
    )
    .toBeVisible();
});

it("reloads unfinished recovery after remount and distinguishes owners from participants", async () => {
  const { bundle } = await setupSyncedVault(generateRecoveryKey());
  const session = { ...testSession(true), userId: bundle.id };
  assert(bundle.passkeyAccess);
  useVault.setState({
    session,
    bundle: { ...bundle, passkeyAccess: { ...bundle.passkeyAccess, recoveryVersion: 2 } },
  });
  const scopes = [true, false].map((owner) => ({
    id: crypto.randomUUID(),
    owner,
    requiredKeyVersion: 3,
    keyVersion: 2,
    complete: false,
  }));
  const progress = {
    userId: bundle.id,
    recoveryVersion: 2,
    requiredRecoveryVersion: 2,
    personalComplete: true,
    workspaces: scopes,
  };
  fetch.mockResolvedValueOnce(Response.json(progress)).mockResolvedValueOnce(
    Response.json({
      ...progress,
      workspaces: scopes.map((scope) => ({ ...scope, keyVersion: 3, complete: true })),
    }),
  );
  const panel = createElement(CompromiseSettings, { busy: false, perform: vi.fn() });
  renderWithQuery(panel);
  await page.getByText("侵害後の復旧（対応中）").click();
  await expect.element(page.getByText(/メンバーを維持して鍵を更新/)).toBeVisible();
  await expect.element(page.getByText(/所有者に共有鍵の更新を依頼/)).toBeVisible();
  flushSync(() => root.render(null));
  queryClient.clear();
  renderWithQuery(panel);
  await page.getByText("侵害後の復旧", { exact: true }).click();
  await expect.element(page.getByText(/3 \/ 3.*更新・配布済み/).nth(1)).toBeVisible();
  fetch.mockRejectedValueOnce(new TypeError("offline"));
  await queryClient.invalidateQueries({ queryKey: ["devices", "compromise"] });
  await expect.element(page.getByText(/復旧状況を確認できません/)).toBeVisible();
  await expect.element(page.getByText(/個人鍵を更新・配布済み/)).not.toBeInTheDocument();
  fetch.mockResolvedValueOnce(Response.json(progress));
  useVault.setState({ bundle });
  await expect.element(page.getByText(/復旧鍵世代が一致しません/)).toBeVisible();
  await expect.element(page.getByText(/個人鍵を更新・配布済み/)).not.toBeInTheDocument();
});
