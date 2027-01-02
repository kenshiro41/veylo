import { createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, assert, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { dismissAppUpdate, useAppUpdate } from "@/application/lifecycle/sw-update.client";
import { useVault } from "@/application/vault.client";
import { AppUpdateBanner, SettingsUpdateAction } from "@/ui/app-update-banner.client";
import { DeviceApprovalBanner } from "@/ui/devices/device-approval.client";
import { ErrorNotice } from "@/ui/error-notice.client";
import { createItem } from "@veylo/core";
import css from "@/styles.css?inline";

let container: HTMLDivElement;
let root: Root;
let style: HTMLStyleElement;

const gen2 = "2222222222222222";
const gen3 = "3333333333333333";
const quotaErrorMessage =
  "保存領域が不足しています。画面を閉じず、サイトデータを削除せずに空き容量を増やして再試行してください。保存後は暗号化バックアップを確認してください。";

function rectsOverlap(a: DOMRect, b: DOMRect) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

beforeEach(() => {
  useAppUpdate.reset();
  useVault.reset();
  style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);
  container = document.createElement("div");
  container.className = "app";
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  style.remove();
  useAppUpdate.reset();
  useVault.reset();
});

const render = () =>
  flushSync(() =>
    root.render(
      createElement(
        "div",
        null,
        createElement(AppUpdateBanner),
        createElement(SettingsUpdateAction),
      ),
    ),
  );

it("renders nothing when idle and never leaks vault or account content in notifications", async () => {
  useVault.setState({
    phase: "open",
    items: [{ ...createItem(), title: "TOP SECRET NOTE TITLE" }],
    accountDisplayName: "secret-account@example.com",
    pending: 2,
  });
  render();
  expect(container.textContent).toBe("");

  flushSync(() =>
    useAppUpdate.setState({
      status: "available",
      targetGeneration: gen2,
      controllerSwitched: false,
      dismissed: false,
    }),
  );
  const banner = page.getByTestId("app-update-banner");
  await expect.element(banner.getByText("アプリの更新があります")).toBeVisible();
  await expect.element(banner.getByText("未送信の変更は端末に保持されます。")).toBeVisible();
  expect(container.textContent).not.toContain("TOP SECRET NOTE TITLE");
  expect(container.textContent).not.toContain("secret-account@example.com");
  expect(container.textContent).not.toContain(gen2);

  dismissAppUpdate();
  await expect.element(banner).not.toBeInTheDocument();
  await expect.element(page.getByTestId("settings-update-action")).toBeVisible();

  flushSync(() =>
    useAppUpdate.setState({
      status: "available",
      targetGeneration: gen3,
      controllerSwitched: false,
      dismissed: false,
    }),
  );
  await expect.element(banner).toBeVisible();
});

it("renders deferred, controllerSwitched, applying, and failed update states clearly", async () => {
  render();
  const banner = page.getByTestId("app-update-banner");

  flushSync(() =>
    useAppUpdate.setState({
      status: "available",
      targetGeneration: gen2,
      controllerSwitched: false,
      dismissed: false,
      deferredReason: "unsaved",
    }),
  );
  await expect.element(banner.getByText("未保存の変更があるため更新を延期しました")).toBeVisible();

  flushSync(() =>
    useAppUpdate.setState({
      status: "available",
      targetGeneration: gen2,
      controllerSwitched: false,
      dismissed: false,
      deferredReason: "save-failed",
    }),
  );
  await expect.element(banner.getByText("保存に失敗したため更新を延期しました")).toBeVisible();

  flushSync(() =>
    useAppUpdate.setState({
      status: "available",
      targetGeneration: gen2,
      controllerSwitched: true,
      dismissed: false,
    }),
  );
  await expect.element(banner.getByRole("button", { name: "再読み込み" })).toBeVisible();

  flushSync(() =>
    useAppUpdate.setState({
      status: "applying",
      targetGeneration: gen2,
      controllerSwitched: false,
    }),
  );
  await expect.element(banner.getByText("更新を準備しています…")).toBeVisible();
  await expect.element(banner.getByRole("button", { name: "更新中" })).toBeDisabled();

  flushSync(() => useAppUpdate.setState({ status: "failed", dismissed: false }));
  await expect.element(banner.getByText("アプリを更新できませんでした")).toBeVisible();
  await expect.element(banner.getByRole("button", { name: "再試行" })).toBeVisible();
});

const notificationViewports = [
  { label: "desktop 1280px", width: 1280, height: 900 },
  { label: "mobile 390px", width: 390, height: 844 },
] as const;

it.for(notificationViewports)(
  "keeps ErrorNotice and AppUpdateBanner non-overlapping and interactive at $label",
  async ({ width, height }) => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    await page.viewport(width, height);
    try {
      useVault.setState({ error: quotaErrorMessage });
      useAppUpdate.setState({
        status: "available",
        targetGeneration: gen2,
        controllerSwitched: false,
        dismissed: false,
      });
      flushSync(() =>
        root.render(
          createElement("div", null, createElement(ErrorNotice), createElement(AppUpdateBanner)),
        ),
      );

      const alert = page.getByRole("alert");
      const banner = page.getByTestId("app-update-banner");
      await expect.element(alert).toBeVisible();
      await expect.element(banner).toBeVisible();

      const alertRect = alert.element().getBoundingClientRect();
      const bannerRect = banner.element().getBoundingClientRect();
      expect(rectsOverlap(alertRect, bannerRect)).toBe(false);

      const updateButton = banner.getByRole("button", { name: "更新する", exact: true });
      const updateRect = updateButton.element().getBoundingClientRect();
      const hitTarget = document.elementFromPoint(
        updateRect.left + updateRect.width / 2,
        updateRect.top + updateRect.height / 2,
      );
      expect(updateButton.element().contains(hitTarget)).toBe(true);

      await banner.getByRole("button", { name: "更新通知を閉じる", exact: true }).click();
      await expect.element(banner).not.toBeInTheDocument();

      await page.getByRole("button", { name: "エラーを閉じる", exact: true }).click();
      await expect.element(alert).not.toBeInTheDocument();
    } finally {
      await page.viewport(prevW, prevH);
    }
  },
);

it.for(notificationViewports)(
  "keeps ErrorNotice and DeviceApprovalBanner non-overlapping and interactive at $label",
  async ({ width, height }) => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    await page.viewport(width, height);
    try {
      const onReview = vi.fn();
      useVault.setState({ error: quotaErrorMessage });
      flushSync(() =>
        root.render(
          createElement(
            "div",
            null,
            createElement(ErrorNotice),
            createElement(DeviceApprovalBanner, {
              pendingDevices: [
                {
                  id: "device-pending-1",
                  name: "新しいノートPC",
                  status: "pending",
                  createdAt: 1000,
                  lastSeenAt: 1000,
                },
              ],
              onReview,
              onDefer: vi.fn(),
            }),
          ),
        ),
      );

      const alert = page.getByRole("alert");
      const reviewButton = page.getByRole("button", { name: "確認する", exact: true });
      await expect.element(alert).toBeVisible();
      await expect.element(reviewButton).toBeVisible();

      const alertRect = alert.element().getBoundingClientRect();
      const bannerElement = reviewButton.element().closest("output");
      assert(bannerElement, "Missing DeviceApprovalBanner output element");
      const bannerRect = bannerElement.getBoundingClientRect();
      expect(rectsOverlap(alertRect, bannerRect)).toBe(false);

      await reviewButton.click();
      expect(onReview).toHaveBeenCalledTimes(1);

      await page.getByRole("button", { name: "エラーを閉じる", exact: true }).click();
      await expect.element(alert).not.toBeInTheDocument();
    } finally {
      await page.viewport(prevW, prevH);
    }
  },
);
