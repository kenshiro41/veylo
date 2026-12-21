import { createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { dismissAppUpdate, useAppUpdate } from "@/application/lifecycle/sw-update.client";
import { useVault } from "@/application/vault.client";
import { AppUpdateBanner, SettingsUpdateAction } from "@/ui/app-update-banner.client";
import { createItem } from "@veylo/core";

let container: HTMLDivElement;
let root: Root;

const gen2 = "2222222222222222";
const gen3 = "3333333333333333";

beforeEach(() => {
  useAppUpdate.reset();
  useVault.reset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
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
  await expect.element(banner.getByText("未送信の変更は端末に保持されます")).toBeVisible();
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
