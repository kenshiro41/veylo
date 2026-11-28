import { StrictMode, createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { useVault } from "@/application/vault.client";
import Panels from "@/ui/panels.client";
import { createItem } from "@veylo/core";

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  conflicts: vi.fn(),
  resolve: vi.fn(),
  save: vi.fn(),
  remove: vi.fn(),
  report: vi.fn(),
}));

vi.mock("@/application/vault.client", async () => {
  const { create } = await import("zustand");
  return {
    useVault: create(() => ({
      items: [],
      selected: null as string | null,
      workspaceId: null,
      workspaces: [],
    })),
    isWorkspaceReadOnly: () => false,
    history: mocks.history,
    conflicts: mocks.conflicts,
    resolve: mocks.resolve,
    save: mocks.save,
    remove: mocks.remove,
    report: mocks.report,
  };
});

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  useVault.setState({ items: [], selected: null, workspaceId: null, workspaces: [] });
  mocks.history.mockReset();
  mocks.conflicts.mockReset();
  mocks.resolve.mockReset();
  mocks.save.mockReset();
  mocks.remove.mockReset();
  mocks.report.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});

it("shows empty state in HistoryDialog when no revisions exist instead of infinite loading", async () => {
  const item = createItem();
  useVault.setState({ items: [item], selected: item.id });
  const deferred = Promise.withResolvers<{
    items: [];
    nextCursor: null;
    hasMore: false;
    reset: false;
  }>();
  mocks.history.mockReturnValueOnce(deferred.promise);
  flushSync(() =>
    root.render(createElement(Panels, { panel: "history", close: vi.fn(), open: vi.fn() })),
  );
  await expect.element(page.getByText("履歴を読み込んでいます…")).toBeVisible();
  deferred.resolve({ items: [], nextCursor: null, hasMore: false, reset: false });
  await expect.element(page.getByText("変更履歴はまだありません。")).toBeVisible();
  await expect.element(page.getByText("履歴を読み込んでいます…")).not.toBeInTheDocument();
});

it("shows an error alert in HistoryDialog when loading history fails", async () => {
  const item = createItem();
  useVault.setState({ items: [item], selected: item.id });
  const failure = new Error("history read failed");
  mocks.history.mockRejectedValueOnce(failure);
  flushSync(() =>
    root.render(createElement(Panels, { panel: "history", close: vi.fn(), open: vi.fn() })),
  );
  await expect.element(page.getByRole("alert")).toHaveTextContent("履歴を読み込めませんでした。");
  expect(mocks.report).toHaveBeenCalledWith(failure);
});

it("auto-closes ConflictsDialog after resolving the last conflict and shows empty state when none exist", async () => {
  const item = createItem();
  const conflict = {
    id: item.id,
    localItem: { ...item, title: "Local Title" },
    remoteItem: { ...item, title: "Remote Title" },
    version: 2,
  };
  mocks.conflicts.mockResolvedValueOnce([conflict]).mockResolvedValueOnce([]);
  mocks.resolve.mockResolvedValueOnce(undefined);
  const close = vi.fn();
  flushSync(() => root.render(createElement(Panels, { panel: "conflicts", close, open: vi.fn() })));
  await page.getByRole("button", { name: "この端末を残す", exact: true }).click();
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());

  flushSync(() => root.render(null));
  mocks.conflicts.mockResolvedValueOnce([]);
  flushSync(() =>
    root.render(createElement(Panels, { panel: "conflicts", close: vi.fn(), open: vi.fn() })),
  );
  await expect.element(page.getByText("未解決の競合はありません。")).toBeVisible();
});

it("paginates HistoryDialog with a load-more button and appends older revisions", async () => {
  const item = createItem();
  useVault.setState({ items: [item], selected: item.id });
  const cursor = { key: [item.id, 2, 0, 2, 200, "rev-2"] as const, epoch: 0 };
  mocks.history
    .mockResolvedValueOnce({
      items: [{ id: "rev-2", date: 200, item: { ...item, title: "Revision 2" } }],
      nextCursor: cursor,
      hasMore: true,
      reset: false,
    })
    .mockResolvedValueOnce({
      items: [{ id: "rev-1", date: 100, item: { ...item, title: "Revision 1" } }],
      nextCursor: null,
      hasMore: false,
      reset: false,
    });
  flushSync(() =>
    root.render(createElement(Panels, { panel: "history", close: vi.fn(), open: vi.fn() })),
  );
  await expect.element(page.getByText("Revision 2")).toBeVisible();
  const moreButton = page.getByRole("button", { name: "さらに読み込む", exact: true });
  await expect.element(moreButton).toBeVisible();
  await moreButton.click();
  await expect.element(page.getByText("Revision 1")).toBeVisible();
  await expect.element(moreButton).not.toBeInTheDocument();
  expect(mocks.history).toHaveBeenNthCalledWith(1, item.id);
  expect(mocks.history).toHaveBeenNthCalledWith(2, item.id, { cursor });
});

it("resets HistoryDialog revisions when load-more returns a stale-cursor reset page", async () => {
  const item = createItem();
  useVault.setState({ items: [item], selected: item.id });
  const staleCursor = { key: [item.id, 0, 1, 3, 300, "rev-c"] as const, epoch: 0 };
  const freshCursor = { key: [item.id, 1, 1, 3, 300, "rev-c"] as const, epoch: 1 };
  mocks.history
    .mockResolvedValueOnce({
      items: [{ id: "rev-c", date: 300, item: { ...item, title: "Rev C" } }],
      nextCursor: staleCursor,
      hasMore: true,
      reset: false,
    })
    .mockResolvedValueOnce({
      items: [{ id: "rev-c", date: 300, item: { ...item, title: "Rev C" } }],
      nextCursor: freshCursor,
      hasMore: true,
      reset: true,
    })
    .mockResolvedValueOnce({
      items: [{ id: "rev-b", date: 200, item: { ...item, title: "Rev B" } }],
      nextCursor: null,
      hasMore: false,
      reset: false,
    });
  flushSync(() =>
    root.render(createElement(Panels, { panel: "history", close: vi.fn(), open: vi.fn() })),
  );
  await expect.element(page.getByText("Rev C")).toBeVisible();
  const moreButton = page.getByRole("button", { name: "さらに読み込む", exact: true });
  await moreButton.click();
  await expect.element(page.getByText("Rev C")).toBeVisible();
  expect(container.querySelectorAll('[data-testid="history-list"] strong').length).toBe(1);
  await moreButton.click();
  await expect.element(page.getByText("Rev B")).toBeVisible();
  expect(container.querySelectorAll('[data-testid="history-list"] strong').length).toBe(2);
});

it("ignores delayed stale history responses and rejections after StrictMode effect re-execution", async () => {
  const item = createItem();
  useVault.setState({ items: [item], selected: item.id });
  type Page = {
    items: { id: string; date: number; item: typeof item }[];
    nextCursor: null;
    hasMore: false;
    reset: false;
  };
  const stale = Promise.withResolvers<Page>();
  const fresh = Promise.withResolvers<Page>();
  mocks.history.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);

  flushSync(() =>
    root.render(
      createElement(
        StrictMode,
        null,
        createElement(Panels, { panel: "history", close: vi.fn(), open: vi.fn() }),
      ),
    ),
  );
  expect(mocks.history).toHaveBeenCalledTimes(2);

  fresh.resolve({
    items: [{ id: "rev-fresh", date: 200, item: { ...item, title: "Fresh B" } }],
    nextCursor: null,
    hasMore: false,
    reset: false,
  });
  await expect.element(page.getByText("Fresh B")).toBeVisible();

  stale.resolve({
    items: [{ id: "rev-stale", date: 100, item: { ...item, title: "Stale A" } }],
    nextCursor: null,
    hasMore: false,
    reset: false,
  });
  await Promise.resolve();
  await expect.element(page.getByText("Fresh B")).toBeVisible();
  await expect.element(page.getByText("Stale A")).not.toBeInTheDocument();

  // Also ensure a delayed rejection from a superseded StrictMode effect does not flip ready to error.
  flushSync(() => root.render(null));
  const staleFail = Promise.withResolvers<Page>();
  const freshOk = Promise.withResolvers<Page>();
  mocks.history.mockReturnValueOnce(staleFail.promise).mockReturnValueOnce(freshOk.promise);
  flushSync(() =>
    root.render(
      createElement(
        StrictMode,
        null,
        createElement(Panels, { panel: "history", close: vi.fn(), open: vi.fn() }),
      ),
    ),
  );
  freshOk.resolve({
    items: [{ id: "rev-fresh-2", date: 300, item: { ...item, title: "Fresh C" } }],
    nextCursor: null,
    hasMore: false,
    reset: false,
  });
  await expect.element(page.getByText("Fresh C")).toBeVisible();
  staleFail.reject(new Error("stale failure"));
  await Promise.resolve();
  await expect.element(page.getByText("Fresh C")).toBeVisible();
  expect(mocks.report).not.toHaveBeenCalled();
});
