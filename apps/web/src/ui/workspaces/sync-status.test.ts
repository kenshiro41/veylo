import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { useVault } from "@/application/vault.client";
import { SyncStatus } from "./sync-status.client";

const { syncRequest, retry } = vi.hoisted(() => ({
  syncRequest: vi.fn<() => Promise<void>>(),
  retry: vi.fn(async () => {}),
}));
vi.mock(import("@/application/vault.client"), async (original) => ({
  ...(await original()),
  syncNow: syncRequest,
  retryLocalSaves: retry,
}));

function mountStatus() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  onTestFinished(() => {
    root.unmount();
    container.remove();
    useVault.reset();
  });
  useVault.reset({
    phase: "open",
    session: { userId: crypto.randomUUID(), deviceId: crypto.randomUUID(), approved: true },
    syncStatus: "同期済み",
  });
  flushSync(() => root.render(createElement(SyncStatus, { compact: false, panel: vi.fn() })));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("announces connectivity and local save recovery outside the popover", async () => {
  const onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  onTestFinished(() => onlineSpy.mockRestore());
  mountStatus();
  const region = page.getByTestId("sync-announcement");
  await expect.element(region).toHaveTextContent("");
  onlineSpy.mockReturnValue(false);
  flushSync(() => window.dispatchEvent(new Event("offline")));
  await expect.element(region).toHaveTextContent("オフラインになりました");
  onlineSpy.mockReturnValue(true);
  flushSync(() => window.dispatchEvent(new Event("online")));
  await expect.element(region).toHaveTextContent("オンラインに復帰しました");
  flushSync(() => useVault.setState({ unsaved: 1, saveFailed: true }));
  await expect.element(region).toHaveTextContent("");
  flushSync(() => useVault.setState({ unsaved: 0, saveFailed: false }));
  await expect.element(region).toHaveTextContent("この端末への保存が復旧しました");
  flushSync(() => useVault.setState({ unsaved: 1 }));
  await expect.element(region).toHaveTextContent("");
});

it("announces repeated raw sync warnings even when pending items mask the indicator", async () => {
  mountStatus();
  const warning = page.getByTestId("sync-warning");
  for (let attempt = 0; attempt < 2; attempt++) {
    flushSync(() => useVault.setState({ pending: 3, syncStatus: "同期を再試行します" }));
    await expect.element(warning).toHaveTextContent("同期を再試行します");
    flushSync(() => useVault.setState({ syncStatus: "同期しています…" }));
    await expect.element(warning).toHaveTextContent("");
  }
  const error = "同期エラー";
  flushSync(() => useVault.setState({ syncStatus: "同期を再試行します", error }));
  await expect.element(warning).toHaveTextContent("");
});

it("announces manual sync completion and avoids stale success after failure", async () => {
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  onTestFinished(() => online.mockRestore());
  mountStatus();
  const region = page.getByTestId("sync-completion");
  const trigger = page.getByTestId("sync-status-button");
  const action = page.getByRole("button", { name: "今すぐ同期" });
  const completion = Promise.withResolvers<void>();
  syncRequest.mockImplementationOnce(() => {
    useVault.setState({ syncStatus: "同期しています…" });
    return completion.promise;
  });
  await trigger.click();
  await action.click();
  await expect.element(region).toHaveTextContent("");
  flushSync(() => useVault.setState({ syncStatus: "同期済み" }));
  completion.resolve();
  await expect.element(region).toHaveTextContent("同期済み");
  syncRequest.mockImplementationOnce(async () => {
    useVault.setState({ syncStatus: "同期しています…" });
    throw new TypeError("network");
  });
  await trigger.click();
  await action.click();
  await expect.element(region).toHaveTextContent("");
  flushSync(() => useVault.setState({ syncStatus: "同期しています…" }));
  flushSync(() => useVault.setState({ syncStatus: "同期済み" }));
  await expect.element(region).toHaveTextContent("");
});

it("announces recovery from sync failures but not ordinary background sync", async () => {
  mountStatus();
  const completion = page.getByTestId("sync-completion");
  const warning = page.getByTestId("sync-warning");
  await expect.element(completion).toHaveTextContent("");
  for (let attempt = 0; attempt < 2; attempt++) {
    flushSync(() => useVault.setState({ pending: 3, syncStatus: "同期を再試行します" }));
    await expect.element(warning).toHaveTextContent("同期を再試行します");
    await expect.element(completion).toHaveTextContent("");
    flushSync(() => useVault.setState({ syncStatus: "同期しています…" }));
    await expect.element(warning).toHaveTextContent("");
    await expect.element(completion).toHaveTextContent("");
    flushSync(() => useVault.setState({ syncStatus: "同期済み" }));
    await expect.element(completion).toHaveTextContent("");
    flushSync(() => useVault.setState({ pending: 0 }));
    await expect.element(completion).toHaveTextContent("同期済み");
    flushSync(() => useVault.setState({ syncStatus: "同期しています…" }));
    await expect.element(completion).toHaveTextContent("");
    flushSync(() => useVault.setState({ syncStatus: "同期済み" }));
    await expect.element(completion).toHaveTextContent("");
  }
});

it.for([
  {
    state: { unsaved: 1, saveFailed: true, pending: 2 },
    label: "この端末への保存に失敗",
    icon: "alert",
  },
  { state: { unsaved: 1, pending: 2 }, label: "この端末に保存しています…", icon: "sync" },
  { state: { syncStatus: "同期しています…", pending: 2 }, label: "同期しています…", icon: "sync" },
  { state: { pending: 2 }, label: "2件の未同期", icon: "sync" },
  { state: { syncStatus: "同期済み" }, label: "同期済み", icon: "check" },
  { state: { syncStatus: "不明な状態" }, label: "不明な状態", icon: "alert" },
])("shows $label with the appropriate icon", async ({ state, label, icon }) => {
  mountStatus();
  flushSync(() => useVault.setState(state));
  await expect
    .element(page.getByRole("button", { name: label }))
    .toHaveAttribute("data-sync-icon", icon);
});

it("keeps pending counts available offline and retries local saves before syncing", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  mountStatus();
  flushSync(() => useVault.setState({ pending: 2 }));
  await page.getByRole("button", { name: "オフライン" }).click();
  await expect.element(page.getByText("2件の未同期")).toBeVisible();
  expect(page.getByRole("button", { name: "今すぐ同期" }).query()).toBeNull();
  flushSync(() => useVault.setState({ unsaved: 1, saveFailed: true }));
  await page.getByRole("button", { name: "保存を再試行" }).click();
  expect(retry).toHaveBeenCalledTimes(1);
  expect(syncRequest).not.toHaveBeenCalled();
});

it("disables resubmission and suppresses stale completion after a workspace switch", async () => {
  mountStatus();
  const task = Promise.withResolvers<void>();
  syncRequest.mockImplementationOnce(() => {
    useVault.setState({ syncStatus: "同期しています…" });
    return task.promise;
  });
  const trigger = page.getByTestId("sync-status-button");
  const action = page.getByRole("button", { name: "今すぐ同期" });
  await trigger.click();
  await action.click();
  await trigger.click();
  await expect.element(action).toBeDisabled();
  expect(syncRequest).toHaveBeenCalledTimes(1);
  flushSync(() => useVault.setState({ workspaceId: crypto.randomUUID(), syncStatus: "同期済み" }));
  task.resolve();
  await expect.element(action).toBeEnabled();
  await expect.element(page.getByTestId("sync-completion")).toHaveTextContent("");
});
