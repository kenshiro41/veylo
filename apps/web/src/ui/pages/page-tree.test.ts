import { type ComponentProps, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, assert, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { runtime } from "@/application/vault-runtime.client";
import {
  closeAccountStore,
  lockVault,
  matchesVaultPageSearch,
  openAccountStore,
  openVault,
  remove,
  save,
  updateTag,
  useVault,
} from "@/application/vault.client";
import { sameTreeItems, sortedTags } from "@/ui/hooks/use-vault-selector";
import { VIRTUALIZE_THRESHOLD } from "@/ui/pages/page-tree-window";
import Sidebar from "@/ui/pages/sidebar.client";
import { createItem, type Item } from "@veylo/core";
import { generateRecoveryKey, setupVault } from "@veylo/crypto";
import { deleteAllAccountStores, registerAccount } from "@veylo/storage";
import css from "@/styles.css?inline";

let stylesheet: HTMLStyleElement;
let root: Root;
let container: HTMLDivElement;
let initial: Awaited<ReturnType<typeof setupVault>>;

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const flushFrames = async () => {
  await nextFrame();
  await nextFrame();
};

function makeHierarchy(groupCount: number): Item[] {
  const items: Item[] = [];
  for (let group = 0; group < groupCount; group++) {
    const label = String(group).padStart(2, "0");
    const rootPage = {
      ...createItem(),
      title: `Group ${label}`,
      order: group,
      tags: [`group-${group % 5}`],
      favorite: group % 10 === 0,
      blocks: [{ type: "paragraph", content: `Root body token ${label}` }],
    };
    const child = {
      ...createItem(rootPage.id),
      title: `Child ${label}`,
      order: 0,
      tags: ["shared-tag"],
      blocks: [{ type: "paragraph", content: `Child body token ${label}` }],
    };
    const grand = {
      ...createItem(child.id),
      title: `Leaf ${label}`,
      order: 0,
      blocks: [{ type: "paragraph", content: `Deep search token ${label}` }],
    };
    items.push(rootPage, child, grand);
  }
  return items;
}

function makeDeepJapaneseItems(longTitle: string): Item[] {
  const deepItems: Item[] = [];
  let parentId: string | null = null;
  for (let depth = 0; depth < 6; depth++) {
    const item: Item = {
      ...createItem(parentId),
      title: depth === 5 ? longTitle : `階層ページ ${depth + 1} ${"詳細".repeat(8)}`,
      order: 0,
      tags: depth === 0 ? ["とても長い日本語のタグ名でも折り返して収まる確認用タグ"] : [],
    };
    deepItems.push(item);
    parentId = item.id;
  }
  return deepItems;
}

function isOrderedBefore(firstId: string, secondId: string) {
  const moved = useVault.getState().items.find((item) => item.id === firstId);
  const prev = useVault.getState().items.find((item) => item.id === secondId);
  return Boolean(moved && prev && moved.order < prev.order);
}

function hydrateItemBody(items: Item[], targetId: string, content: string): Item[] {
  return items.map((item) =>
    item.id === targetId ? { ...item, blocks: [{ type: "paragraph", content }] } : item,
  );
}

const sidebarSlot: Pick<ComponentProps<typeof Sidebar>, "children"> = { children: null };

function mountSidebar(choose = vi.fn<(item: Item) => void>()) {
  flushSync(() =>
    root.render(
      createElement(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            width: "272px",
            height: "640px",
          },
        },
        createElement(Sidebar, {
          ...sidebarSlot,
          choose,
          panel: vi.fn(),
          dark: false,
          toggleDark: vi.fn(),
        }),
      ),
    ),
  );
  return choose;
}

async function seedUnlockedVault(items: Item[], workspaceId = initial.bundle.vaults[0].id) {
  const store = await openAccountStore(initial.bundle.id);
  registerAccount(initial.bundle.id, "local", true);
  useVault.setState({ accountId: initial.bundle.id, hasLocalVault: true });
  await store.meta.put({ key: "bundle", value: initial.bundle });
  await openVault(initial.recoveryKey);
  for (const item of items) {
    await save(item);
  }
  useVault.setState({ workspaceId, selected: items[0]?.id ?? null });
}

beforeAll(async () => {
  initial = await setupVault(generateRecoveryKey());
  initial.vakBytes.fill(0);
});

beforeEach(async () => {
  stylesheet = document.createElement("style");
  stylesheet.textContent = css;
  document.head.append(stylesheet);
  localStorage.clear();
  await deleteAllAccountStores();
  runtime.pageSearchIndex.clear();
  useVault.reset();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(Response.json({ error: "AUTH_REQUIRED" }, { status: 401 })),
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  try {
    flushSync(() => root.unmount());
    await lockVault();
  } finally {
    runtime.pageSearchIndex.clear();
    closeAccountStore();
    try {
      await deleteAllAccountStores();
    } finally {
      container.remove();
      stylesheet.remove();
      useVault.reset();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  }
});

afterAll(() => {
  initial.keys.clear();
});

it("virtualizes large trees, scrolls rows, reveals off-screen selection, and resets on search", async () => {
  const items = makeHierarchy(90); // 270 pages > VIRTUALIZE_THRESHOLD (100)
  expect(items.length).toBeGreaterThan(VIRTUALIZE_THRESHOLD);
  const workspaceId = crypto.randomUUID();
  useVault.setState({
    phase: "open",
    accountId: "local-test-acc",
    workspaceId,
    workspaces: [
      { id: workspaceId, ownerId: "local-test-acc", metadata: null, name: "Large Vault" },
    ],
    items,
    selected: items[0].id,
  });

  mountSidebar();
  await flushFrames();

  const links = () => container.querySelectorAll<HTMLButtonElement>('[data-testid="page-link"]');
  const scrollEl = container.querySelector<HTMLElement>('[data-testid="sidebar-scroll"]');
  assert(scrollEl);

  expect(links().length).toBeGreaterThan(20);
  expect(links().length).toBeLessThan(VIRTUALIZE_THRESHOLD);
  expect(scrollEl.scrollHeight).toBeGreaterThan(5000);
  expect(container.textContent).toContain("Group 00");
  expect(container.textContent).not.toContain("Leaf 89");

  // Scroll to middle
  scrollEl.scrollTop = Math.floor(scrollEl.scrollHeight * 0.48);
  scrollEl.dispatchEvent(new Event("scroll"));
  await flushFrames();
  expect(links().length).toBeLessThan(VIRTUALIZE_THRESHOLD);
  expect(container.textContent).toContain("Group 43");

  // Scroll to bottom
  scrollEl.scrollTop = scrollEl.scrollHeight;
  scrollEl.dispatchEvent(new Event("scroll"));
  await flushFrames();
  expect(container.textContent).toContain("Leaf 89");
  expect(links().length).toBeLessThan(VIRTUALIZE_THRESHOLD);

  // Off-screen selection inside a collapsed ancestor (scroll up & reveal)
  scrollEl.scrollTop = 0;
  scrollEl.dispatchEvent(new Event("scroll"));
  await flushFrames();
  await page.getByRole("button", { name: "Group 00の子ページを折りたたむ", exact: true }).click();
  await flushFrames();
  expect(container.textContent).not.toContain("Child 00");

  scrollEl.scrollTop = scrollEl.scrollHeight;
  scrollEl.dispatchEvent(new Event("scroll"));
  await flushFrames();

  const collapsedGrand = items[2];
  flushSync(() => useVault.setState({ selected: collapsedGrand.id }));
  await flushFrames();
  expect(container.textContent).toContain("Child 00");
  const currentButton = container.querySelector<HTMLButtonElement>('[aria-current="page"]');
  expect(currentButton?.value).toBe(collapsedGrand.id);
  expect(scrollEl.scrollTop).toBeLessThan(400);

  // Search while scrolled deep resets scrollTop to top and updates <output>
  scrollEl.scrollTop = Math.floor(scrollEl.scrollHeight * 0.8);
  scrollEl.dispatchEvent(new Event("scroll"));
  await flushFrames();

  await page.getByRole("button", { name: "検索", exact: true }).click();
  const search = page.getByLabelText("ページを検索");
  await search.fill("Deep search token 89");
  await flushFrames();
  expect(scrollEl.scrollTop).toBe(0);
  expect(container.textContent).toContain("Leaf 89");

  await search.fill("no-such-page-999");
  await flushFrames();
  const status = page.getByRole("navigation", { name: "ページ一覧" }).getByRole("status");
  await expect.element(status).toHaveTextContent("見つかりませんでした");

  await search.fill("");
  await flushFrames();
  await expect.element(status).toHaveTextContent("");
  expect(links().length).toBeLessThan(VIRTUALIZE_THRESHOLD);
  expect(scrollEl.scrollHeight).toBeGreaterThan(5000);
});

it("preserves #157 order controls, Alt+Arrow reorder, readOnly guard, and dragend cleanup", async () => {
  const roots = Array.from({ length: 120 }, (_, index) => ({
    ...createItem(),
    title: `Order Page ${String(index).padStart(3, "0")}`,
    order: index,
  }));
  await seedUnlockedVault(roots);
  mountSidebar();
  await flushFrames();

  const scrollEl = container.querySelector<HTMLElement>('[data-testid="sidebar-scroll"]');
  assert(scrollEl);

  // Scroll selected first row off-screen; #157 controls stay mounted & functional
  scrollEl.scrollTop = scrollEl.scrollHeight;
  scrollEl.dispatchEvent(new Event("scroll"));
  await flushFrames();
  expect(container.querySelector('[aria-current="page"]')).toBeNull();

  const nav = page.getByRole("navigation", { name: "ページ一覧" });
  await nav.getByRole("button", { name: "選択ページの並べ替え", exact: true }).click();
  const up = nav.getByRole("button", { name: "上へ移動", exact: true });
  const down = nav.getByRole("button", { name: "下へ移動", exact: true });
  await expect.element(up).toHaveAttribute("aria-disabled", "true");
  await expect.element(down).toHaveAttribute("aria-disabled", "false");

  await down.click();
  await flushFrames();
  const afterClick = useVault.getState().items.find((item) => item.id === roots[0].id);
  const displaced = useVault.getState().items.find((item) => item.id === roots[1].id);
  assert(afterClick);
  assert(displaced);
  expect(afterClick.order).toBeGreaterThan(displaced.order);

  // Scroll back to bottom so the bottom virtualized row mounts, then test Alt+ArrowUp reorder
  scrollEl.scrollTop = scrollEl.scrollHeight;
  scrollEl.dispatchEvent(new Event("scroll"));
  await flushFrames();
  const bottomLink = container.querySelector<HTMLButtonElement>(
    `button[data-testid="page-link"][value="${roots[119].id}"]`,
  );
  assert(bottomLink);
  bottomLink.focus();
  await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
  await expect.poll(() => isOrderedBefore(roots[119].id, roots[118].id)).toBe(true);

  // Window dragend clears dragging state even if drop does not fire on row
  const dragLink = container.querySelector<HTMLButtonElement>('[data-testid="page-link"]');
  assert(dragLink);
  const transfer = new DataTransfer();
  flushSync(() =>
    dragLink.dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: transfer })),
  );
  expect(dragLink.dataset.dragging).toBe("true");
  flushSync(() => window.dispatchEvent(new Event("dragend")));
  expect(dragLink.dataset.dragging).toBeUndefined();

  // Viewer permission (readOnly) hides order controls, disables dragging and Alt+Arrow
  const workspaceId = useVault.getState().workspaceId;
  assert(workspaceId);
  flushSync(() =>
    useVault.setState({
      workspaceId,
      workspaces: [
        {
          id: workspaceId,
          ownerId: "owner-1",
          metadata: null,
          name: "Shared Viewer",
          role: "viewer",
        },
      ],
    }),
  );
  await flushFrames();
  expect(nav.getByRole("button", { name: "選択ページの並べ替え", exact: true }).query()).toBeNull();
  const readOnlyLink = container.querySelector<HTMLButtonElement>(
    `button[data-testid="page-link"][value="${roots[119].id}"]`,
  );
  assert(readOnlyLink);
  expect(readOnlyLink.draggable).toBe(false);
  const orderBefore = useVault.getState().items.find((item) => item.id === roots[119].id)?.order;
  readOnlyLink.focus();
  await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
  await flushFrames();
  expect(useVault.getState().items.find((item) => item.id === roots[119].id)?.order).toBe(
    orderBefore,
  );
});

it("updates search index on local edits, sync body hydration, and deletes, and clears on scope/lock", async () => {
  const first = {
    ...createItem(),
    title: "Initial Alpha",
    order: 0,
    tags: ["keep"],
    blocks: [{ type: "paragraph", content: "Old local body" }],
  };
  const uncached = {
    ...createItem(),
    title: "Uncached Page",
    order: 1,
    blocks: [],
  };
  await seedUnlockedVault([first, uncached]);
  useVault.setState({ uncachedPages: new Set([uncached.id]) });
  mountSidebar();
  await flushFrames();

  await page.getByRole("button", { name: "検索", exact: true }).click();
  const search = page.getByLabelText("ページを検索");
  await search.fill("local-edit-token");
  await flushFrames();
  const status = page.getByRole("navigation", { name: "ページ一覧" }).getByRole("status");
  await expect.element(status).toHaveTextContent("見つかりませんでした");

  // Local edit updates Item reference and immediately matches search
  await save({
    ...first,
    title: "Edited Alpha",
    tags: ["edited-tag"],
    blocks: [{ type: "paragraph", content: "Contains local-edit-token" }],
  });
  await expect
    .element(page.getByRole("navigation", { name: "ページ一覧" }))
    .toMatchTextContent(/Edited Alpha/);
  expect(runtime.pageSearchIndex.size).toBeGreaterThan(0);

  await search.fill("local-edit-token tag:edited-tag no:attachment");
  await expect
    .element(page.getByRole("navigation", { name: "ページ一覧" }))
    .toMatchTextContent(/Edited Alpha/);
  await search.fill("local-edit-token tag:edited-tag has:attachment");
  await expect.element(status).toHaveTextContent("見つかりませんでした");

  // Sync / uncached body arrival replaces Item ref and matches immediately
  await search.fill("hydrated-sync-body");
  await expect.element(status).toHaveTextContent("見つかりませんでした");
  flushSync(() =>
    useVault.setState({
      items: hydrateItemBody(useVault.getState().items, uncached.id, "Contains hydrated-sync-body"),
      uncachedPages: new Set(),
    }),
  );
  await expect
    .element(page.getByRole("navigation", { name: "ページ一覧" }))
    .toMatchTextContent(/Uncached Page/);
  expect(runtime.pageSearchIndex.size).toBe(2);

  // Removing a page drops it from search results and evicts it from PageSearchIndex
  const hydratedUncached = useVault.getState().items.find((item) => item.id === uncached.id);
  assert(hydratedUncached);
  await remove(hydratedUncached);
  await expect.element(status).toHaveTextContent("見つかりませんでした");
  expect(runtime.pageSearchIndex.size).toBe(1);

  // Workspace switch clears PageSearchIndex
  const nextWorkspace = crypto.randomUUID();
  flushSync(() => useVault.setState({ workspaceId: nextWorkspace }));
  expect(runtime.pageSearchIndex.size).toBe(0);

  // Repopulate then account switch clears PageSearchIndex
  const edited = useVault.getState().items.find((item) => item.id === first.id);
  assert(edited);
  expect(matchesVaultPageSearch(edited, "edited alpha")).toBe(true);
  expect(runtime.pageSearchIndex.size).toBe(1);
  flushSync(() => useVault.setState({ accountId: "another-account" }));
  expect(runtime.pageSearchIndex.size).toBe(0);

  // Repopulate then lockVault clears PageSearchIndex, clears DOM plaintext, and sortedTags([]) is []
  expect(matchesVaultPageSearch(edited, "edited alpha")).toBe(true);
  expect(runtime.pageSearchIndex.size).toBe(1);
  await lockVault();
  expect(runtime.pageSearchIndex.size).toBe(0);
  expect(container.textContent).not.toContain("Edited Alpha");
  expect(sortedTags(useVault.getState().items)).toStrictEqual([]);
});

it("keeps consistent control heights and avoids horizontal overflow on narrow sidebars with deep Japanese pages", async () => {
  const longTitle =
    "とても長い日本語のページタイトルで狭幅サイドバーでも横溢れせず全文へアクセスできること".repeat(
      2,
    );
  const deepItems = makeDeepJapaneseItems(longTitle);
  await seedUnlockedVault(deepItems);
  flushSync(() =>
    root.render(
      createElement(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            width: "200px",
            height: "640px",
          },
        },
        createElement(Sidebar, {
          ...sidebarSlot,
          choose: vi.fn(),
          panel: vi.fn(),
          dark: false,
          toggleDark: vi.fn(),
        }),
      ),
    ),
  );
  await flushFrames();

  const scrollEl = container.querySelector<HTMLElement>('[data-testid="sidebar-scroll"]');
  assert(scrollEl);
  expect(scrollEl.scrollWidth).toBeLessThanOrEqual(scrollEl.clientWidth + 1);

  const sectionLock = page.getByRole("button", { name: "プライベート", exact: true });
  const addButton = page.getByRole("button", { name: "ページを追加", exact: true });
  for (const locator of [sectionLock, addButton]) {
    expect(locator.element().getBoundingClientRect().height).toBe(28);
  }

  const workspaceTrigger = page.getByRole("button", { name: /^ワークスペースを切り替え / });
  const searchToggle = page.getByRole("button", { name: "検索", exact: true });
  const allNotes = page.getByRole("button", { name: /すべてのページ/ });
  const favorites = page.getByRole("button", { name: "お気に入り", exact: true });
  const tagsToggle = page.getByRole("button", { name: "タグ", exact: true });
  const settings = page.getByRole("button", { name: "設定とセキュリティ", exact: true });
  const lock = page.getByRole("button", { name: "ロック", exact: true });
  const themeToggle = page.getByRole("button", { name: "テーマ切り替え", exact: true });
  for (const locator of [
    workspaceTrigger,
    searchToggle,
    allNotes,
    favorites,
    tagsToggle,
    settings,
    lock,
    themeToggle,
  ]) {
    expect(locator.element().getBoundingClientRect().height).toBe(32);
  }

  const pageLinks = container.querySelectorAll<HTMLButtonElement>('[data-testid="page-link"]');
  expect(pageLinks).toHaveLength(6);
  for (const link of pageLinks) {
    expect(link.getBoundingClientRect().height).toBe(32);
    expect(link.scrollWidth).toBeLessThanOrEqual(link.clientWidth + 1);
  }
  const deepest = pageLinks[5];
  expect(deepest.textContent).toContain(longTitle);
  expect(deepest.title).toContain(longTitle);

  await tagsToggle.click();
  const tagsList = page.getByRole("listbox", { name: "タグで絞り込み" });
  await expect.element(tagsList).toBeVisible();
  expect(tagsList.element().scrollWidth).toBeLessThanOrEqual(tagsList.element().clientWidth + 1);
  const tagOption = page.getByRole("option", { name: /とても長い日本語のタグ名/ });
  expect(tagOption.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(32);
  await tagOption.click();
  expect(page.getByRole("listbox", { name: "タグで絞り込み" }).query()).toBeNull();
  const activeTag = page.getByTestId("active-tag-filter");
  await expect.element(activeTag).toBeVisible();
  await activeTag.getByRole("button", { name: /を解除$/ }).click();
  await expect.element(activeTag).not.toBeInTheDocument();
});

it("aligns flat page rows with nav rows and streamlines search, empty state, switcher, and pending approval", async () => {
  const only = { ...createItem(), title: "Single Flat Page", order: 0 };
  await seedUnlockedVault([only]);
  const panel = vi.fn();
  flushSync(() =>
    root.render(
      createElement(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            width: "272px",
            height: "640px",
          },
        },
        createElement(Sidebar, {
          ...sidebarSlot,
          choose: vi.fn(),
          panel,
          dark: false,
          toggleDark: vi.fn(),
        }),
      ),
    ),
  );
  await flushFrames();

  const nav = page.getByRole("navigation", { name: "ページ一覧" });
  expect(nav.getByRole("button", { name: "選択ページの並べ替え", exact: true }).query()).toBeNull();
  expect(page.getByRole("button", { name: "新しいページ", exact: true }).query()).toBeNull();
  expect(page.getByRole("button", { name: "端末の承認待ち", exact: true }).query()).toBeNull();

  const allNotesText = container
    .querySelector<HTMLElement>('[aria-label="保管庫"] button span')
    ?.getBoundingClientRect();
  const pageTitleText = container
    .querySelector<HTMLElement>('[data-testid="page-link-title"]')
    ?.getBoundingClientRect();
  assert(allNotesText);
  assert(pageTitleText);
  expect(Math.abs(allNotesText.x - pageTitleText.x)).toBeLessThanOrEqual(1);

  // Search toggle -> div container (no nested interactive label) -> keyboard clear keeps focus -> IME/Escape closes search
  const searchToggle = page.getByRole("button", { name: "検索", exact: true });
  await searchToggle.click();
  const searchBox = container.querySelector('[data-testid="sidebar-search"]');
  expect(searchBox?.tagName).toBe("DIV");
  const searchInput = page.getByLabelText("ページを検索");
  await expect.element(searchInput).toHaveFocus();
  await searchInput.fill("Single");
  searchInput.element().dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Escape",
      isComposing: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await expect.element(searchInput).toHaveValue("Single");
  await expect.element(searchInput).toHaveFocus();
  const clearButton = page.getByRole("button", { name: "検索をクリア", exact: true });
  expect(clearButton.element().closest("label")).toBeNull();
  await userEvent.keyboard("{Tab}");
  await expect.element(clearButton).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(searchInput).toHaveValue("");
  await expect.element(searchInput).toHaveFocus();
  await userEvent.keyboard("Single");
  await expect.element(searchInput).toHaveValue("Single");
  await userEvent.keyboard("{Escape}");
  await expect.element(searchInput).toHaveValue("");
  await expect.element(searchInput).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(searchToggle).toHaveFocus();
  expect(page.getByLabelText("ページを検索").query()).toBeNull();

  // Workspace switcher keyboard navigation reaches settings action and passes trigger as origin
  const switcher = page.getByRole("button", { name: /^ワークスペースを切り替え / });
  switcher.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("個人 · 自分専用", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("combobox", { name: "ワークスペースを検索" })).toHaveFocus();
  await userEvent.keyboard("{Tab}");
  const wsSettingsButton = page.getByRole("button", { name: "ワークスペースの設定", exact: true });
  await expect.element(wsSettingsButton).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(panel).toHaveBeenCalledWith("workspaces", switcher.element());
  await expect
    .element(page.getByRole("combobox", { name: "ワークスペースを検索" }))
    .not.toBeInTheDocument();

  // Pending approval button appears only when session.approved === false
  flushSync(() =>
    useVault.setState({
      session: { userId: "user-1", deviceId: "dev-1", approved: false },
    }),
  );
  const pendingButton = page.getByRole("button", { name: "端末の承認待ち", exact: true });
  await expect.element(pendingButton).toBeVisible();
  await pendingButton.click();
  expect(panel).toHaveBeenCalledWith("devices", pendingButton.element());

  // Empty state renders single-page creation button when vault has 0 pages and is editable
  flushSync(() => useVault.setState({ items: [], selected: null }));
  await expect.element(page.getByText("まだページがありません", { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "新しいページ", exact: true }))
    .toBeVisible();
});

it("keeps tag selection, individual removal, and clearing reachable without pushing down pages even with 1000+ distinct tags and pages", async () => {
  const items = Array.from({ length: 1050 }, (_, index) => ({
    ...createItem(),
    title: `Scale Page ${String(index).padStart(4, "0")}`,
    order: index,
    tags: [`tag-${String(index).padStart(4, "0")}`],
  }));
  const workspaceId = crypto.randomUUID();
  useVault.setState({
    phase: "open",
    accountId: "local-test-acc",
    workspaceId,
    workspaces: [
      { id: workspaceId, ownerId: "local-test-acc", metadata: null, name: "Scale Vault" },
    ],
    items,
    selected: items[0].id,
  });

  flushSync(() =>
    root.render(
      createElement(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            width: "272px",
            height: "640px",
          },
        },
        createElement(Sidebar, {
          ...sidebarSlot,
          choose: vi.fn(),
          panel: vi.fn(),
          dark: false,
          toggleDark: vi.fn(),
        }),
      ),
    ),
  );
  await flushFrames();

  const scrollEl = container.querySelector<HTMLElement>('[data-testid="sidebar-scroll"]');
  assert(scrollEl);
  expect(scrollEl.scrollTop).toBe(0);
  expect(scrollEl.scrollHeight).toBeGreaterThan(30000);
  expect(container.querySelectorAll('[data-testid="page-link"]').length).toBeLessThan(
    VIRTUALIZE_THRESHOLD,
  );

  const tagsToggle = page.getByRole("button", { name: "タグ", exact: true });
  const nav = page.getByRole("navigation", { name: "ページ一覧" });
  const scrollRect = scrollEl.getBoundingClientRect();
  const toggleRect = tagsToggle.element().getBoundingClientRect();
  expect(toggleRect.top).toBeGreaterThanOrEqual(scrollRect.top - 1);
  expect(toggleRect.bottom).toBeLessThanOrEqual(scrollRect.bottom + 1);
  const navTopBefore = nav.element().getBoundingClientRect().top;

  await tagsToggle.click();
  const tagSearch = page.getByRole("combobox", { name: "タグフィルターを検索", exact: true });
  await expect.element(tagSearch).toBeVisible();
  await expect.element(tagSearch).toHaveFocus();
  expect(Math.abs(nav.element().getBoundingClientRect().top - navTopBefore)).toBeLessThanOrEqual(1);

  await tagSearch.fill("tag-0999");
  await page.getByRole("option", { name: "tag-0999", exact: true }).click();
  expect(page.getByRole("listbox", { name: "タグで絞り込み" }).query()).toBeNull();
  const activeTag = page.getByTestId("active-tag-filter");
  await expect.element(activeTag).toMatchTextContent(/#tag-0999/);
  await expect.element(nav).toMatchTextContent(/Scale Page 0999/);
  await expect.element(nav).not.toMatchTextContent(/Scale Page 0001/);

  await tagsToggle.click();
  await page.getByRole("combobox", { name: "タグフィルターを検索", exact: true }).fill("tag-0001");
  await page.getByRole("option", { name: "tag-0001", exact: true }).click();
  await expect.element(activeTag).toMatchTextContent(/#tag-0001/);
  await expect.element(nav).toMatchTextContent(/見つかりませんでした/);
  await activeTag.getByRole("button", { name: "#tag-0999 を解除" }).click();
  await expect.element(nav).toMatchTextContent(/Scale Page 0001/);
  await expect.element(nav).not.toMatchTextContent(/Scale Page 0999/);

  await activeTag.getByRole("button", { name: /を解除$/ }).click();
  await expect.element(activeTag).not.toBeInTheDocument();
  await flushFrames();
  expect(scrollEl.scrollHeight).toBeGreaterThan(30000);
  await expect.element(nav).toMatchTextContent(/Scale Page 0000/);
  await expect.element(nav).toMatchTextContent(/Scale Page 0001/);
});

it("requires every selected tag and clears all filters together", async () => {
  await seedUnlockedVault([
    { ...createItem(), title: "Both", tags: ["work", "draft"] },
    { ...createItem(), title: "Work only", tags: ["work"] },
    { ...createItem(), title: "Draft only", tags: ["draft"] },
  ]);
  mountSidebar();
  const toggle = page.getByRole("button", { name: "タグ", exact: true });
  const nav = page.getByRole("navigation", { name: "ページ一覧" });
  for (const name of ["work", "draft"]) {
    await toggle.click();
    await page.getByRole("option", { name, exact: true }).click();
  }
  await expect.element(nav).toMatchTextContent(/Both/);
  await expect.element(nav).not.toMatchTextContent(/only/);
  await page.getByTestId("active-tag-filter").getByRole("button", { name: "すべて解除" }).click();
  await expect.element(toggle).toHaveFocus();
  await expect.element(nav).toMatchTextContent(/Work only/);
  await expect.element(nav).toMatchTextContent(/Draft only/);
});

it("drops only the renamed tag and keeps it cleared if the name returns", async () => {
  await seedUnlockedVault([{ ...createItem(), tags: ["draft", "work"] }]);
  mountSidebar();
  const toggle = page.getByRole("button", { name: "タグ", exact: true });
  for (const name of ["draft", "work"]) {
    await toggle.click();
    await page.getByRole("option", { name, exact: true }).click();
  }
  const filter = page.getByTestId("active-tag-filter");
  await updateTag("draft", "final");
  await expect.element(filter).not.toMatchTextContent(/draft/);
  await updateTag("final", "draft");
  await expect.element(filter).not.toMatchTextContent(/draft/);
  await expect.element(filter).toMatchTextContent(/work/);
  await toggle.click();
  await page.getByRole("option", { name: "work（解除）" }).click();
  await expect.element(filter).not.toBeInTheDocument();
});

it("reuses search results for copied lists but observes changed pages", () => {
  const items = [createItem(), createItem()];
  expect(sameTreeItems(items, [...items], true, false)).toBe(true);
  const edited = { ...items[1], blocks: [{ type: "paragraph", content: "new" }] };
  expect(sameTreeItems(items, [items[0], edited], true, false)).toBe(false);
});

function rowMenuTrigger(name: string) {
  return page
    .getByTestId("page-row")
    .filter({ has: page.getByTestId("page-link-title").getByText(name, { exact: true }) })
    .getByRole("button", { name: "ページ操作メニュー", exact: true });
}

it("executes child creation, favorite, lock, duplicate, and trash request from row context menu", async () => {
  const parent = { ...createItem(), title: "Parent", order: 0 };
  const existingChild = { ...createItem(parent.id), title: "Existing Child", order: 0 };
  const other = {
    ...createItem(),
    title: "Other Page",
    order: 1,
    tags: ["memo"],
    blocks: [{ type: "paragraph", content: "Other body text" }],
  };
  await seedUnlockedVault([parent, existingChild, other]);
  const panel = vi.fn();
  flushSync(() =>
    root.render(
      createElement(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            width: "272px",
            height: "640px",
          },
        },
        createElement(Sidebar, {
          ...sidebarSlot,
          choose: vi.fn(),
          panel,
          dark: false,
          toggleDark: vi.fn(),
        }),
      ),
    ),
  );
  await flushFrames();

  // Collapse Parent before testing non-selected actions on Other Page.
  await page.getByRole("button", { name: "Parentの子ページを折りたたむ", exact: true }).click();
  expect(container.textContent).not.toContain("Existing Child");

  const otherMenuTrigger = rowMenuTrigger("Other Page");

  // Toggle favorite on non-selected page without changing selection.
  await otherMenuTrigger.click();
  await page.getByRole("menuitem", { name: "お気に入りに追加", exact: true }).click();
  await expect
    .poll(() => useVault.getState().items.find((item) => item.id === other.id)?.favorite)
    .toBe(true);
  expect(useVault.getState().selected).toBe(parent.id);

  await otherMenuTrigger.click();
  await page.getByRole("menuitem", { name: "お気に入りから外す", exact: true }).click();
  await expect
    .poll(() => useVault.getState().items.find((item) => item.id === other.id)?.favorite)
    .toBe(false);

  // Lock page -> Trash item is aria-disabled and does not invoke panel("delete"), then unlock -> Trash invokes panel.
  await otherMenuTrigger.click();
  await page.getByRole("menuitem", { name: "ページをロック", exact: true }).click();
  await expect
    .poll(() => useVault.getState().items.find((item) => item.id === other.id)?.locked)
    .toBe(true);

  await otherMenuTrigger.click();
  const disabledTrash = page.getByRole("menuitem", { name: "ゴミ箱へ移動", exact: true });
  await expect.element(disabledTrash).toHaveAttribute("aria-disabled", "true");
  await disabledTrash.click({ force: true });
  expect(panel).not.toHaveBeenCalled();

  await page.getByRole("menuitem", { name: "ページのロックを解除", exact: true }).click();
  await expect
    .poll(() => useVault.getState().items.find((item) => item.id === other.id)?.locked)
    .toBe(false);

  await otherMenuTrigger.click();
  await page.getByRole("menuitem", { name: "ゴミ箱へ移動", exact: true }).click();
  expect(panel).toHaveBeenCalledExactlyOnceWith("delete", otherMenuTrigger.element(), other.id);

  // Duplicate non-selected page creates unlocked sibling copy.
  await otherMenuTrigger.click();
  await page.getByRole("menuitem", { name: "複製", exact: true }).click();
  await expect
    .poll(() => useVault.getState().items.some((item) => item.title === "Other Pageのコピー"))
    .toBe(true);
  const duplicated = useVault.getState().items.find((item) => item.title === "Other Pageのコピー");
  assert(duplicated);
  expect(duplicated.parentId).toBeNull();
  expect(duplicated.tags).toStrictEqual(["memo"]);
  expect(duplicated.locked).toBe(false);

  // Create child under collapsed Parent automatically reveals the parent subtree.
  await rowMenuTrigger("Parent").click();
  await page.getByRole("menuitem", { name: "子ページを作成", exact: true }).click();
  await expect
    .poll(() => useVault.getState().items.filter((item) => item.parentId === parent.id).length)
    .toBe(2);
  await flushFrames();
  expect(container.textContent).toContain("Existing Child");
});

function pageRowByTitle(title: string): HTMLElement {
  const titleElement = [
    ...container.querySelectorAll<HTMLElement>('[data-testid="page-link-title"]'),
  ].find((element) => element.textContent === title);
  assert(titleElement);
  const row = titleElement.closest<HTMLElement>('[data-testid="page-row"]');
  assert(row);
  return row;
}

function rowConnector(row: HTMLElement): HTMLElement {
  const connector = row.querySelector<HTMLElement>('[data-testid="page-tree-connector"]');
  assert(connector);
  return connector;
}

function rowIcon(row: HTMLElement): HTMLElement {
  const icon = row.querySelector<HTMLElement>('[data-testid="page-link"] > span');
  assert(icon);
  return icon;
}

function rowToggleSvg(row: HTMLElement): SVGSVGElement {
  const toggle = row.querySelector<HTMLButtonElement>("button[aria-expanded]");
  assert(toggle);
  const svg = toggle.querySelector<SVGSVGElement>("svg");
  assert(svg);
  return svg;
}

function expectTreeConnectors() {
  const rootRow = pageRowByTitle("Root");
  expect(rootRow.querySelector('[data-testid="page-tree-guides"]')).toBeNull();
  const child1Row = pageRowByTitle("Child 1");
  const grandchildRow = pageRowByTitle("Grandchild");
  const child2Row = pageRowByTitle("Child 2");
  const child1Connector = rowConnector(child1Row);
  expect(child1Connector.dataset.lastSibling).toBe("false");
  expect(rowConnector(grandchildRow).dataset.lastSibling).toBe("true");
  expect(rowConnector(child2Row).dataset.lastSibling).toBe("true");
  for (const row of [child1Row, grandchildRow, child2Row]) {
    expect(rowConnector(row).getBoundingClientRect().right).toBeLessThanOrEqual(
      rowIcon(row).getBoundingClientRect().left,
    );
  }
  expect(child1Connector.getBoundingClientRect().right).toBeLessThanOrEqual(
    rowToggleSvg(child1Row).getBoundingClientRect().left,
  );
}

function expectFlatFilteredRows(
  titles: readonly string[],
  flatTitleX: number,
  expectedCount: number,
) {
  expect(container.querySelectorAll('[data-testid="page-tree-guides"]')).toHaveLength(0);
  expect(container.querySelectorAll('[data-testid="page-tree-connector"]')).toHaveLength(0);
  expect(container.querySelectorAll('[data-testid="page-row"]')).toHaveLength(expectedCount);
  for (const title of titles) {
    const row = pageRowByTitle(title);
    expect(row.style.getPropertyValue("--page-depth")).toBe("0");
    const titleElement = row.querySelector<HTMLElement>('[data-testid="page-link-title"]');
    assert(titleElement);
    expect(Math.abs(titleElement.getBoundingClientRect().x - flatTitleX)).toBeLessThanOrEqual(1);
  }
}

it("renders L-shaped tree connectors and hides guides while filtering (#481)", async () => {
  const rootPage = { ...createItem(), title: "Root", order: 0 };
  const child1 = {
    ...createItem(rootPage.id),
    title: "Child 1",
    order: 0,
    favorite: true,
    tags: ["focus-tag"],
  };
  const grandchild = {
    ...createItem(child1.id),
    title: "Grandchild",
    order: 0,
    favorite: true,
    tags: ["focus-tag"],
  };
  const child2 = {
    ...createItem(rootPage.id),
    title: "Child 2",
    order: 1,
    favorite: true,
    tags: ["other-tag"],
  };
  await seedUnlockedVault([rootPage, child1, grandchild, child2]);
  mountSidebar();
  await flushFrames();

  expect(container.querySelectorAll('[data-testid="page-row"]')).toHaveLength(4);
  expectTreeConnectors();

  const navTitle = container.querySelector<HTMLElement>('[aria-label="保管庫"] button span');
  assert(navTitle);
  const flatTitleX = navTitle.getBoundingClientRect().x;

  const favorites = page.getByRole("button", { name: "お気に入り", exact: true });
  await favorites.click();
  await flushFrames();
  expectFlatFilteredRows(["Child 1", "Grandchild", "Child 2"], flatTitleX, 3);
  await favorites.click();
  await flushFrames();
  expectTreeConnectors();

  await page.getByRole("button", { name: "タグ", exact: true }).click();
  await page.getByRole("option", { name: "focus-tag", exact: true }).click();
  await flushFrames();
  expectFlatFilteredRows(["Child 1", "Grandchild"], flatTitleX, 2);
  await page.getByRole("button", { name: "#focus-tag を解除", exact: true }).click();
  await flushFrames();
  expectTreeConnectors();

  await page.getByRole("button", { name: "検索", exact: true }).click();
  const search = page.getByLabelText("ページを検索");
  await search.fill("Grandchild");
  await flushFrames();
  expectFlatFilteredRows(["Grandchild"], flatTitleX, 1);
  await search.fill("");
  await flushFrames();
  expectTreeConnectors();
});

it("supports keyboard access to row context menu and enforces uncached and readOnly guards", async () => {
  const alpha = { ...createItem(), title: "Alpha", order: 0 };
  const beta = { ...createItem(), title: "Beta", order: 1 };
  await seedUnlockedVault([alpha, beta]);
  useVault.setState({ uncachedPages: new Set([beta.id]) });
  mountSidebar();
  await flushFrames();

  // Keyboard Tab from page link reaches the row context menu trigger and reveals it.
  const alphaLink = container.querySelector<HTMLButtonElement>(
    `button[data-testid="page-link"][value="${alpha.id}"]`,
  );
  assert(alphaLink);
  alphaLink.focus();
  await userEvent.keyboard("{Tab}");
  const alphaMenuTrigger = rowMenuTrigger("Alpha");
  await expect.element(alphaMenuTrigger).toHaveFocus();
  await expect.element(alphaMenuTrigger).toHaveAccessibleDescription("Alpha");
  expect(getComputedStyle(alphaMenuTrigger.element()).opacity).toBe("1");

  // Open via Enter, navigate items with ArrowDown, close via Escape restoring focus to trigger.
  await userEvent.keyboard("{Enter}");
  const menu = page.getByRole("menu", { name: "Alphaの操作メニュー", exact: true });
  await expect.element(menu).toBeVisible();
  await expect
    .element(page.getByRole("menuitem", { name: "子ページを作成", exact: true }))
    .toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  await expect
    .element(page.getByRole("menuitem", { name: "お気に入りに追加", exact: true }))
    .toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(menu).not.toBeInTheDocument();
  await expect.element(alphaMenuTrigger).toHaveFocus();

  // Uncached row disables metadata mutations (favorite / lock) while keeping menu accessible.
  await rowMenuTrigger("Beta").click();
  await expect
    .element(page.getByRole("menuitem", { name: "お気に入りに追加", exact: true }))
    .toHaveAttribute("aria-disabled", "true");
  await expect
    .element(page.getByRole("menuitem", { name: "ページをロック", exact: true }))
    .toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");

  // Viewer permission (readOnly) hides all row context menu triggers.
  const workspaceId = useVault.getState().workspaceId;
  assert(workspaceId);
  flushSync(() =>
    useVault.setState({
      workspaceId,
      workspaces: [
        {
          id: workspaceId,
          ownerId: "owner-1",
          metadata: null,
          name: "Shared Viewer",
          role: "viewer",
        },
      ],
    }),
  );
  await flushFrames();
  expect(container.querySelectorAll('[data-testid="page-row-menu-trigger"]')).toHaveLength(0);
});
