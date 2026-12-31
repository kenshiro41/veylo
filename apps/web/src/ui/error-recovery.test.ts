import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { useVault } from "@/application/vault.client";
import { AppErrorBoundary } from "./error-boundary.client";
import { ErrorNotice } from "./error-notice.client";

function mount() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container, { onCaughtError: vi.fn() });
  onTestFinished(() => {
    root.unmount();
    container.remove();
    useVault.reset();
  });
  return root;
}

afterEach(() => vi.restoreAllMocks());

it("shows the error in the top layer on the next frame and clears the vault error on dismissal", async () => {
  const root = mount();
  useVault.reset({ error: "保存エラー" });
  flushSync(() => root.render(createElement(ErrorNotice)));
  expect(document.querySelector(":popover-open")).toBeNull();
  await expect.element(page.getByRole("alert")).toHaveTextContent("保存エラー");
  expect(page.getByRole("alert").element().matches(":popover-open")).toBe(true);
  await page.getByRole("button", { name: "エラーを閉じる" }).click();
  expect(useVault.getState().error).toBe("");
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
});

it("cancels the pending popover frame when the notice unmounts", () => {
  const root = mount();
  useVault.reset({ error: "保存エラー" });
  const request = vi.spyOn(window, "requestAnimationFrame");
  const cancel = vi.spyOn(window, "cancelAnimationFrame");
  flushSync(() => root.render(createElement(ErrorNotice)));
  expect(request).toHaveBeenCalledTimes(1);
  flushSync(() => root.render(null));
  expect(cancel).toHaveBeenCalledWith(request.mock.results[0].value);
});

function renderFailure(onReset?: () => void) {
  const root = mount();
  let broken = true;
  function Child() {
    if (broken) throw new Error("render failure");
    return "復旧しました";
  }
  flushSync(() => root.render(createElement(AppErrorBoundary, { onReset }, createElement(Child))));
  broken = false;
  return page.getByRole("button", { name: "再読み込み" });
}

it("resets the error boundary and resumes rendering its children", async () => {
  const reset = vi.fn();
  await renderFailure(reset).click();
  expect(reset).toHaveBeenCalledTimes(1);
  await expect.element(page.getByText("復旧しました")).toBeVisible();
});

it("requests a browser reload when no reset handler is provided", async () => {
  const reload = vi.fn((event: NavigateEvent) => event.preventDefault());
  window.navigation.addEventListener("navigate", reload);
  onTestFinished(() => window.navigation.removeEventListener("navigate", reload));
  await renderFailure().click();
  expect(reload).toHaveBeenCalledWith(expect.objectContaining({ navigationType: "reload" }));
});
