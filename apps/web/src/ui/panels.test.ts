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
  attachmentUrl: vi.fn(),
  readOnly: false,
}));

vi.mock("@/application/vault.client", async () => {
  const { useVault: vault } = await import("@/application/vault-state.client");
  return {
    useVault: vault,
    isWorkspaceReadOnly: () => mocks.readOnly,
    attachmentUrl: mocks.attachmentUrl,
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
  useVault.reset({ phase: "open" });
  mocks.history.mockReset();
  mocks.conflicts.mockReset();
  mocks.resolve.mockReset();
  mocks.save.mockReset();
  mocks.remove.mockReset();
  mocks.report.mockReset();
  mocks.attachmentUrl.mockReset();
  mocks.readOnly = false;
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
    local: { revisionId: "local", deleted: false },
    remote: { revisionId: "remote", deleted: false },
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

it("previews the selected revision without saving, then restores exactly that revision", async () => {
  const item = createItem();
  const previous = {
    ...item,
    title: "Previous",
    blocks: [{ type: "paragraph", content: "Long " + "x".repeat(1200) + " END" }],
  };
  useVault.setState({ items: [item], selected: item.id });
  mocks.history.mockResolvedValue({
    items: [{ id: "previous", date: 100, item: previous }],
    nextCursor: null,
    hasMore: false,
    reset: false,
  });
  mocks.save.mockResolvedValue(undefined);
  const close = vi.fn();
  flushSync(() => root.render(createElement(Panels, { panel: "history", close, open: vi.fn() })));
  await page.getByRole("button", { name: /Previous.*内容を確認/ }).click();
  const preview = page.getByRole("region", { name: "本文" });
  await expect.element(preview).toHaveTextContent(/END/);
  expect(mocks.save).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "この版を復元" }).click();
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(mocks.save).toHaveBeenCalledWith(previous);
});

it("removes preview when the vault locks", async () => {
  const item = createItem();
  useVault.setState({ items: [item], selected: item.id });
  mocks.history.mockResolvedValue({
    items: [{ id: "secret", date: 100, item: { ...item, title: "Secret revision" } }],
    nextCursor: null,
    hasMore: false,
    reset: false,
  });
  flushSync(() =>
    root.render(createElement(Panels, { panel: "history", close: vi.fn(), open: vi.fn() })),
  );
  await page.getByRole("button", { name: /Secret revision.*内容を確認/ }).click();
  await expect.element(page.getByRole("region", { name: "本文" })).toBeVisible();
  useVault.setState({ phase: "locked" });
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it.each([
  ["この端末を残す", "local"],
  ["別の端末を残す", "remote"],
  ["両方を残す", "both"],
] as const)(
  "compares both branches and resolves the displayed conflict using %s",
  async (label, choice) => {
    const item = createItem();
    const conflict = {
      id: item.id,
      version: 2,
      local: { revisionId: "local", deleted: false },
      remote: { revisionId: "remote", deleted: false },
      localItem: {
        ...item,
        title: "Local",
        blocks: [{ type: "paragraph", content: "local body" }],
      },
      remoteItem: {
        ...item,
        title: "Remote",
        blocks: [{ type: "paragraph", content: "remote body" }],
      },
    };
    const pending = Promise.withResolvers<void>();
    mocks.conflicts.mockResolvedValueOnce([conflict]).mockResolvedValueOnce([]);
    mocks.resolve.mockReturnValueOnce(pending.promise);
    const close = vi.fn();
    flushSync(() =>
      root.render(createElement(Panels, { panel: "conflicts", close, open: vi.fn() })),
    );
    await expect.element(page.getByText("local body")).toBeVisible();
    await expect.element(page.getByText("remote body")).toBeVisible();
    expect(mocks.resolve).not.toHaveBeenCalled();
    await page.getByRole("button", { name: label, exact: true }).click();
    await expect.element(page.getByRole("button", { name: "両方を残す" })).toBeDisabled();
    expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith(item.id, choice, conflict);
    pending.resolve();
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  },
);

it("requires a fresh conflict preview after resolution fails", async () => {
  const item = createItem();
  const conflict = {
    id: item.id,
    version: 2,
    local: { revisionId: "local", deleted: false },
    remote: { revisionId: "remote", deleted: false },
    localItem: { ...item, title: "Local before" },
    remoteItem: { ...item, title: "Remote before" },
  };
  mocks.conflicts
    .mockResolvedValueOnce([conflict])
    .mockResolvedValueOnce([{ ...conflict, remoteItem: { ...item, title: "Remote after" } }]);
  mocks.resolve.mockRejectedValueOnce(new Error("conflict changed"));
  flushSync(() =>
    root.render(createElement(Panels, { panel: "conflicts", close: vi.fn(), open: vi.fn() })),
  );
  await page.getByRole("button", { name: "この端末を残す" }).click();
  await expect.element(page.getByRole("alert")).toHaveTextContent("最新の内容");
  await expect.element(page.getByText("Remote before")).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "この端末を残す" }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: "最新の内容を読み込む" }).click();
  await expect.element(page.getByText("Remote after")).toBeVisible();
});

it("previews structured and inert content in a read-only workspace", async () => {
  const item = createItem();
  const previous = {
    ...item,
    title: "Read-only revision",
    blocks: [
      { type: "table", content: { rows: [{ cells: [[{ type: "text", text: "Cell value" }]] }] } },
      { type: "checkListItem", props: { checked: true }, content: "Completed task" },
      { type: "codeBlock", content: "const x = 1;" },
      {
        type: "paragraph",
        content: [
          {
            type: "link",
            href: "https://example.invalid/private",
            content: [{ type: "text", text: "External link" }],
          },
        ],
      },
      {
        type: "image",
        props: { name: "External image", url: "https://example.invalid/image.png" },
      },
    ],
  };
  mocks.readOnly = true;
  useVault.setState({ items: [item], selected: item.id });
  mocks.history.mockResolvedValue({
    items: [{ id: "readonly", date: 100, item: previous }],
    nextCursor: null,
    hasMore: false,
    reset: false,
  });
  flushSync(() =>
    root.render(createElement(Panels, { panel: "history", close: vi.fn(), open: vi.fn() })),
  );
  await page.getByRole("button", { name: /Read-only revision.*内容を確認/ }).click();
  const body = page.getByRole("region", { name: "本文" });
  await expect.element(body.getByRole("table")).toHaveTextContent("Cell value");
  await expect.element(body).toHaveTextContent("Completed task");
  await expect.element(body).toHaveTextContent("const x = 1;");
  await expect.element(body).toHaveTextContent("External link");
  await expect.element(body.getByRole("link")).not.toBeInTheDocument();
  await expect.element(body.getByRole("img")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "この版を復元" })).not.toBeInTheDocument();
  expect(mocks.attachmentUrl).not.toHaveBeenCalled();
  expect(mocks.save).not.toHaveBeenCalled();
});
