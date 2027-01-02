import { StrictMode, createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, assert, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { useVault } from "@/application/vault.client";
import Panels from "@/ui/panels.client";
import { createItem } from "@veylo/core";
import css from "@/styles.css?inline";

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  conflicts: vi.fn(),
  resolve: vi.fn(),
  restoreRevision: vi.fn(),
  remove: vi.fn(),
  report: vi.fn(),
  attachmentUrl: vi.fn(),
  releaseAttachmentUrl: vi.fn((url: string) => URL.revokeObjectURL(url)),
  readOnly: false,
}));

vi.mock("@/application/vault.client", async () => {
  const { useVault: vault } = await import("@/application/vault-state.client");
  return {
    useVault: vault,
    isWorkspaceReadOnly: () => mocks.readOnly,
    attachmentUrl: mocks.attachmentUrl,
    releaseAttachmentUrl: mocks.releaseAttachmentUrl,
    history: mocks.history,
    conflicts: mocks.conflicts,
    resolve: mocks.resolve,
    restoreRevision: mocks.restoreRevision,
    remove: mocks.remove,
    report: mocks.report,
  };
});

let root: Root;
let container: HTMLDivElement;
let stylesheet: HTMLStyleElement;

beforeEach(() => {
  stylesheet = document.createElement("style");
  stylesheet.textContent = css;
  document.head.append(stylesheet);
  useVault.reset({ phase: "open" });
  mocks.history.mockReset();
  mocks.conflicts.mockReset();
  mocks.resolve.mockReset();
  mocks.restoreRevision.mockReset();
  mocks.remove.mockReset();
  mocks.report.mockReset();
  mocks.attachmentUrl.mockReset();
  mocks.releaseAttachmentUrl.mockClear();
  mocks.readOnly = false;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  stylesheet.remove();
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
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));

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
  await page.getByRole("button", { name: /Rev C.*内容を確認/ }).click();
  await expect.element(page.getByRole("region", { name: "本文" })).toBeVisible();
  const moreButton = page.getByRole("button", { name: "さらに読み込む", exact: true });
  await moreButton.click();
  await expect.element(page.getByRole("region", { name: "本文" })).not.toBeInTheDocument();
  await expect.element(page.getByText("Rev C")).toBeVisible();
  expect(container.querySelectorAll('[data-testid="history-list"] strong')).toHaveLength(1);
  await moreButton.click();
  await expect.element(page.getByText("Rev B")).toBeVisible();
  expect(container.querySelectorAll('[data-testid="history-list"] strong')).toHaveLength(2);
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
  await vi.waitFor(() => expect(mocks.history).toHaveBeenCalledTimes(2));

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
  mocks.restoreRevision.mockResolvedValue(undefined);
  const close = vi.fn();
  flushSync(() => root.render(createElement(Panels, { panel: "history", close, open: vi.fn() })));
  await page.getByRole("button", { name: /Previous.*内容を確認/ }).click();
  const preview = page.getByRole("region", { name: "本文" });
  await expect.element(preview).toHaveTextContent("Long " + "x".repeat(1200) + " END");
  expect(mocks.restoreRevision).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "この版を復元" }).click();
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(mocks.restoreRevision).toHaveBeenCalledWith(previous);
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

it.for([
  ["この端末を残す", "local"],
  ["別の端末を残す", "remote"],
  ["両方を残す", "both"],
] as const)(
  "compares both branches and resolves the displayed conflict using %s",
  async ([label, choice]) => {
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
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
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
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("競合を確認できませんでした。最新の内容を読み込んでください。");
  await expect
    .element(page.getByRole("heading", { name: /Remote before/ }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "この端末を残す" }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: "最新の内容を読み込む" }).click();
  await expect.element(page.getByRole("heading", { name: /Remote after/ })).toBeVisible();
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
  const content = body.element().textContent;
  expect(content).toContain("完了：☑ Completed task");
  expect(content).toContain("const x = 1;");
  expect(content).toContain("External link (https://example.invalid/private)");
  await expect.element(body.getByRole("link")).not.toBeInTheDocument();
  await expect.element(body.getByRole("img")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "この版を復元" })).not.toBeInTheDocument();
  expect(mocks.attachmentUrl).not.toHaveBeenCalled();
  expect(mocks.restoreRevision).not.toHaveBeenCalled();
});

it("hides revision restore when the selected page is locked", async () => {
  const item = { ...createItem(), title: "Locked page", locked: true };
  const previous = { ...item, title: "Earlier version", locked: false };
  useVault.setState({ items: [item], selected: item.id });
  mocks.history.mockResolvedValue({
    items: [{ id: "locked-rev", date: 100, item: previous }],
    nextCursor: null,
    hasMore: false,
    reset: false,
  });
  flushSync(() =>
    root.render(createElement(Panels, { panel: "history", close: vi.fn(), open: vi.fn() })),
  );
  await page.getByRole("button", { name: /Earlier version.*内容を確認/ }).click();
  await expect.element(page.getByText("編集ロック")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "この版を復元" })).not.toBeInTheDocument();
});

async function previewRevision(blocks: unknown[]) {
  const item = createItem();
  useVault.setState({ items: [item], selected: item.id });
  mocks.history.mockResolvedValue({
    items: [{ id: "preview", date: 100, item: { ...item, title: "Preview", blocks } }],
    nextCursor: null,
    hasMore: false,
    reset: false,
  });
  const close = vi.fn();
  flushSync(() => root.render(createElement(Panels, { panel: "history", close, open: vi.fn() })));
  await page.getByRole("button", { name: /Preview.*内容を確認/ }).click();
  return close;
}

it("retains block and inline colors, toggle contents, divider and list hierarchy", async () => {
  await previewRevision([
    { type: "heading", props: { level: 1, backgroundColor: "yellow" }, content: "Heading" },
    {
      type: "paragraph",
      props: { backgroundColor: "blue" },
      content: [
        {
          type: "text",
          text: "highlight",
          styles: { backgroundColor: "yellow", textColor: "red" },
        },
      ],
    },
    {
      type: "toggleListItem",
      props: { backgroundColor: "orange" },
      content: "Details",
      children: [{ type: "paragraph", content: "Nested detail" }],
    },
    {
      type: "numberedListItem",
      props: { start: 3 },
      content: "First",
      children: [{ type: "bulletListItem", content: "Nested list item" }],
    },
    { type: "numberedListItem", content: "Second" },
    { type: "divider" },
    { type: "futureBlock" },
  ]);
  const body = page.getByRole("region", { name: "本文" });
  await expect.element(body.getByRole("separator")).toBeVisible();
  await expect.element(body.getByText("Nested detail")).toBeVisible();
  await expect.element(body.getByText("未対応のブロック：futureBlock")).toBeVisible();
  const region = document.querySelector('section[aria-label="本文"]');
  const highlight = region?.querySelector(
    '[data-background-color="blue"] [data-background-color="yellow"][data-text-color="red"]',
  );
  expect(highlight?.textContent).toBe("highlight");
  assert(highlight, "Highlight is missing");
  expect(getComputedStyle(highlight).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  const first = region?.querySelector("ol > li");
  expect(first?.getAttribute("value")).toBe("3");
  expect(first?.querySelector("ul > li")?.textContent).toBe("Nested list item");
  expect(region?.querySelectorAll("ol > li")).toHaveLength(2);
});

it("handles success attachment resolution and releases owned URLs", async () => {
  const pending = Promise.withResolvers<string>();
  mocks.attachmentUrl.mockReturnValueOnce(pending.promise);
  await previewRevision([
    { type: "file", props: { url: `veylo-file:${crypto.randomUUID()}`, name: "private.txt" } },
  ]);
  await page.getByRole("button", { name: "添付を確認" }).click();
  const url = URL.createObjectURL(new Blob(["private"]));
  pending.resolve(url);
  await expect
    .element(page.getByRole("link", { name: "添付をダウンロード" }))
    .toHaveAttribute("href", url);
  useVault.setState({ phase: "locked" });
  await vi.waitFor(() => expect(mocks.releaseAttachmentUrl).toHaveBeenCalledExactlyOnceWith(url));
});

it("handles missing attachment resolution without releasing URLs", async () => {
  const pending = Promise.withResolvers<string>();
  mocks.attachmentUrl.mockReturnValueOnce(pending.promise);
  await previewRevision([
    { type: "file", props: { url: `veylo-file:${crypto.randomUUID()}`, name: "private.txt" } },
  ]);
  await page.getByRole("button", { name: "添付を確認" }).click();
  pending.reject(new Error("missing"));
  await expect.element(page.getByText("添付を取得できませんでした。")).toBeVisible();
  expect(mocks.releaseAttachmentUrl).not.toHaveBeenCalled();
});

it("handles late attachment resolution after unmount and releases owned URLs", async () => {
  const pending = Promise.withResolvers<string>();
  mocks.attachmentUrl.mockReturnValueOnce(pending.promise);
  await previewRevision([
    { type: "file", props: { url: `veylo-file:${crypto.randomUUID()}`, name: "private.txt" } },
  ]);
  await page.getByRole("button", { name: "添付を確認" }).click();
  const url = URL.createObjectURL(new Blob(["private"]));
  flushSync(() => root.render(null));
  pending.resolve(url);
  await vi.waitFor(() => expect(mocks.releaseAttachmentUrl).toHaveBeenCalledExactlyOnceWith(url));
});

it("prevents duplicate restoration and permits retry after failure", async () => {
  const pending = Promise.withResolvers<void>();
  mocks.restoreRevision.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(undefined);
  const close = await previewRevision([{ type: "paragraph", content: "Restore content" }]);
  const button = page.getByRole("button", { name: "この版を復元" });
  await button.click();
  await expect.element(button).toBeDisabled();
  expect(mocks.restoreRevision).toHaveBeenCalledTimes(1);
  pending.reject(new Error("save failed"));
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent(
      "復元できませんでした。未保存の変更がある場合は、閉じて保存を再試行してください。",
    );
  expect(close).not.toHaveBeenCalled();
  await button.click();
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(mocks.restoreRevision).toHaveBeenCalledTimes(2);
});

it.for([
  { scope: "page", changeScope: () => useVault.setState({ selected: crypto.randomUUID() }) },
  { scope: "account", changeScope: () => useVault.setState({ accountId: crypto.randomUUID() }) },
])("discards selected history on $scope change", async ({ changeScope }) => {
  await previewRevision([{ type: "paragraph", content: "Previous private content" }]);
  mocks.history.mockResolvedValue({ items: [], nextCursor: null, hasMore: false, reset: false });
  changeScope();
  await expect.element(page.getByText("Previous private content")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "この版を復元" })).not.toBeInTheDocument();
});

it("allows a viewer to compare conflicts without resolving them", async () => {
  mocks.readOnly = true;
  const item = createItem();
  mocks.conflicts.mockResolvedValue([
    {
      id: item.id,
      local: { revisionId: "local" },
      remote: { revisionId: "remote" },
      localItem: { ...item, title: "Viewer local" },
      remoteItem: { ...item, title: "Viewer remote" },
    },
  ]);
  flushSync(() =>
    root.render(createElement(Panels, { panel: "conflicts", close: vi.fn(), open: vi.fn() })),
  );
  await expect.element(page.getByRole("heading", { name: /Viewer remote/ })).toBeVisible();
  for (const name of ["この端末を残す", "別の端末を残す", "両方を残す"]) {
    await expect.element(page.getByRole("button", { name })).not.toBeInTheDocument();
  }
  expect(mocks.resolve).not.toHaveBeenCalled();
});

it("distinguishes same-named parents by current hierarchy and identity", async () => {
  const firstRoot = { ...createItem(), title: "First root" };
  const secondRoot = { ...createItem(), title: "Second root" };
  const localParent = { ...createItem(firstRoot.id), title: "資料" };
  const remoteParent = { ...createItem(secondRoot.id), title: "資料" };
  const item = createItem(localParent.id);
  useVault.setState({
    items: [firstRoot, secondRoot, localParent, remoteParent, item],
    selected: item.id,
  });
  mocks.conflicts.mockResolvedValue([
    {
      id: item.id,
      version: 2,
      local: { revisionId: "local" },
      remote: { revisionId: "remote" },
      localItem: item,
      remoteItem: { ...item, parentId: remoteParent.id },
    },
  ]);
  flushSync(() =>
    root.render(createElement(Panels, { panel: "conflicts", close: vi.fn(), open: vi.fn() })),
  );
  await expect
    .element(page.getByText(`First root / 資料（ID: ${localParent.id}）`, { exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByText(`Second root / 資料（ID: ${remoteParent.id}）`, { exact: true }))
    .toBeVisible();
  useVault.setState({ items: [firstRoot, localParent, item] });
  await expect
    .element(page.getByText(`現在は確認できません（ID: ${remoteParent.id}）`, { exact: true }))
    .toBeVisible();
});

it("distinguishes a tag containing punctuation from multiple tags and no tags", async () => {
  const item = createItem();
  useVault.setState({ items: [item], selected: item.id });
  mocks.history.mockResolvedValue({
    items: [
      { id: "single", date: 300, item: { ...item, title: "Single", tags: ["仕事、個人"] } },
      { id: "multiple", date: 200, item: { ...item, title: "Multiple", tags: ["仕事", "個人"] } },
      { id: "empty", date: 100, item: { ...item, title: "Empty", tags: [] } },
    ],
    nextCursor: null,
    hasMore: false,
    reset: false,
  });
  flushSync(() =>
    root.render(createElement(Panels, { panel: "history", close: vi.fn(), open: vi.fn() })),
  );
  await page.getByRole("button", { name: /Single.*内容を確認/ }).click();
  await expect
    .element(page.getByRole("list", { name: "タグ" }).getByRole("listitem"))
    .toHaveTextContent("仕事、個人");
  await page.getByRole("button", { name: /Multiple.*内容を確認/ }).click();
  const tags = page.getByRole("list", { name: "タグ" });
  await expect.element(tags.getByText("仕事", { exact: true })).toBeVisible();
  await expect.element(tags.getByText("個人", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /Empty.*内容を確認/ }).click();
  await expect.element(page.getByRole("list", { name: "タグ" })).not.toBeInTheDocument();
  const metadata = document.querySelector('[aria-label="選択した履歴"] dl');
  expect(metadata?.querySelector("dd")?.textContent).toBe("なし");
});

it("shows conflict diff summary, pane regions, wide dialog, and empty-title fallback", async () => {
  const previousWidth = window.innerWidth;
  const previousHeight = window.innerHeight;
  await page.viewport(1280, 900);
  try {
    const item = createItem();
    mocks.conflicts.mockResolvedValue([
      {
        id: item.id,
        version: 2,
        local: { revisionId: "local", deleted: false },
        remote: { revisionId: "remote", deleted: true },
        localItem: {
          ...item,
          title: "Local branch",
          tags: ["A"],
          blocks: [{ type: "paragraph", content: "local content" }],
        },
        remoteItem: {
          ...item,
          title: "Remote branch",
          tags: ["B"],
          blocks: [{ type: "paragraph", content: "remote content" }],
        },
      },
      {
        id: crypto.randomUUID(),
        version: 3,
        local: { revisionId: "empty-local", deleted: false },
        remote: { revisionId: "empty-remote", deleted: false },
        localItem: { ...item, id: crypto.randomUUID(), title: "   " },
        remoteItem: { ...item, id: crypto.randomUUID(), title: "" },
      },
    ]);
    flushSync(() =>
      root.render(createElement(Panels, { panel: "conflicts", close: vi.fn(), open: vi.fn() })),
    );
    const dialog = page.getByRole("dialog", { name: "編集内容を確認" });
    await expect.element(dialog).toBeVisible();
    expect(dialog.element().getBoundingClientRect().width).toBeGreaterThan(560);
    await expect
      .element(page.getByText("違いがある項目：タイトル・タグ・本文・削除状態"))
      .toBeVisible();
    const localPane = page.getByRole("region", { name: "この端末" }).first();
    const remotePane = page.getByRole("region", { name: "別の端末" }).first();
    await expect.element(localPane.getByText("local content")).toBeVisible();
    await expect.element(remotePane.getByText("remote content")).toBeVisible();
    await expect.element(page.getByRole("article", { name: "無題のページ" })).toBeVisible();
  } finally {
    await page.viewport(previousWidth, previousHeight);
  }
});

it("renders pageBreak and table headerCols in PagePreview", async () => {
  await previewRevision([
    {
      type: "table",
      content: {
        headerRows: 1,
        headerCols: 1,
        rows: [
          {
            cells: [[{ type: "text", text: "Corner" }], [{ type: "text", text: "ColHead" }]],
          },
          {
            cells: [[{ type: "text", text: "RowHead" }], [{ type: "text", text: "BodyCell" }]],
          },
        ],
      },
    },
    { type: "pageBreak" },
  ]);
  const body = page.getByRole("region", { name: "本文" });
  await expect.element(body.getByRole("separator", { name: "区切り線" })).toBeVisible();
  const table = body.getByRole("table").element();
  expect(table.querySelector('th[scope="col"]')?.textContent).toBe("Corner");
  expect(table.querySelectorAll('th[scope="col"]')).toHaveLength(2);
  expect(table.querySelector('th[scope="row"]')?.textContent).toBe("RowHead");
  expect(table.querySelector("td")?.textContent).toBe("BodyCell");
});

it("deletes targetPageId instead of the selected page and blocks deletion when target is locked", async () => {
  const selected = { ...createItem(), title: "Selected Page" };
  const target = { ...createItem(), title: "Sidebar Target" };
  const locked = { ...createItem(), title: "Locked Target", locked: true };
  useVault.setState({ items: [selected, target, locked], selected: selected.id });
  mocks.remove.mockResolvedValue(undefined);
  const close = vi.fn();

  flushSync(() =>
    root.render(
      createElement(Panels, {
        panel: "delete",
        targetPageId: target.id,
        close,
        open: vi.fn(),
      }),
    ),
  );
  const dialog = page.getByRole("dialog", { name: "このページをゴミ箱へ移動しますか？" });
  await expect.element(dialog).toMatchTextContent(/「Sidebar Target」をゴミ箱へ移動し/);
  await dialog.getByRole("button", { name: "ゴミ箱へ移動", exact: true }).click();
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(target);

  mocks.remove.mockClear();
  flushSync(() =>
    root.render(
      createElement(Panels, {
        panel: "delete",
        targetPageId: locked.id,
        close: vi.fn(),
        open: vi.fn(),
      }),
    ),
  );
  await expect
    .element(page.getByRole("button", { name: "ゴミ箱へ移動", exact: true }))
    .toBeDisabled();
  expect(mocks.remove).not.toHaveBeenCalled();
});
