import { type ComponentProps, createElement, Profiler, StrictMode } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, assert, beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import * as VaultModule from "@/application/vault.client";
import type * as DocumentModule from "@/ui/editor/document.client";
import type * as PageTreeModule from "@/ui/pages/page-tree.client";
import type * as SidebarModule from "@/ui/pages/sidebar.client";
import { WorkspaceSwitcher } from "@/ui/pages/workspace-switcher.client";
import type * as WorkspaceSwitchers from "@/ui/pages/workspace-switcher.client";
import { PageBreadcrumbs } from "@/ui/workspaces/page-breadcrumbs.client";
import Workspace from "@/ui/workspaces/workspace.client";
import { createItem, type Item } from "@veylo/core";
import css from "@/styles.css?inline";
const { useVault } = VaultModule;
const syncRequest = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock("@/application/vault.client", async (importOriginal) => {
  const original = await importOriginal<typeof VaultModule>();
  return { ...original, syncNow: syncRequest };
});
const counters = vi.hoisted(() => ({
  document: 0,
  pageTree: 0,
  sidebar: 0,
}));
vi.mock("@/ui/pages/workspace-switcher.client", async (importOriginal) => {
  const original = await importOriginal<typeof WorkspaceSwitchers>();
  return {
    ...original,
    WorkspaceSwitcher: vi.fn((props: ComponentProps<typeof original.WorkspaceSwitcher>) =>
      createElement(original.WorkspaceSwitcher, props),
    ),
  };
});
vi.mock("@/ui/editor/document.client", async (importOriginal) => {
  const original = await importOriginal<typeof DocumentModule>();
  return {
    ...original,
    default: ({ item }: { item: DocumentModule.DocumentItem | undefined }) => {
      counters.document++;
      return createElement("article", null, item?.title);
    },
  };
});
vi.mock("@/ui/pages/page-tree.client", async (importOriginal) => {
  const original = await importOriginal<typeof PageTreeModule>();
  return {
    PageTree: (props: ComponentProps<typeof original.PageTree>) => {
      counters.pageTree++;
      return createElement(original.PageTree, props);
    },
  };
});
vi.mock("@/ui/pages/sidebar.client", async (importOriginal) => {
  const original = await importOriginal<typeof SidebarModule>();
  return {
    default: (props: ComponentProps<typeof original.default>) => {
      counters.sidebar++;
      return createElement(original.default, props);
    },
  };
});
let stylesheet: HTMLStyleElement;
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  stylesheet = document.createElement("style");
  stylesheet.textContent = css;
  document.head.append(stylesheet);
  useVault.reset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  stylesheet.remove();
  useVault.reset();
  vi.clearAllMocks();
});
function mountWorkspace() {
  const items = Array.from({ length: 100 }, (_, i) => ({ ...createItem(), title: `Page ${i}` }));
  useVault.setState({ phase: "open", items, selected: items[0].id });
  const durations: number[] = [];
  flushSync(() =>
    root.render(
      createElement(
        Profiler,
        {
          id: "workspace",
          onRender: (_id, phase, duration) => {
            if (phase !== "mount") durations.push(duration);
          },
        },
        createElement(Workspace, { dark: false, toggleDark: () => {}, panel: () => {} }),
      ),
    ),
  );
  for (const item of items.slice(1, 4)) flushSync(() => useVault.setState({ selected: item.id }));
  vi.mocked(WorkspaceSwitcher).mockClear();
  counters.document = 0;
  counters.pageTree = 0;
  counters.sidebar = 0;
  durations.length = 0;
  return { items, durations };
}

function patchItemAt(items: Item[], index: number, patch: Partial<Item>): Item[] {
  return items.map((entry, idx) => (idx === index ? { ...entry, ...patch } : entry));
}

function patchItemById(items: Item[], id: string, patch: Partial<Item>): Item[] {
  return items.map((item) => (item.id === id ? { ...item, ...patch } : item));
}

function buildPageChain(items: Item[], titles: string[]): Item[] {
  return items.slice(0, titles.length).map((item, index) => ({
    ...item,
    title: titles[index],
    parentId: index ? items[index - 1].id : null,
  }));
}

function restoreViewportOnFinish() {
  const previousWidth = window.innerWidth;
  const previousHeight = window.innerHeight;
  onTestFinished(async () => {
    await page.viewport(previousWidth, previousHeight);
  });
}

function restoreSidebarWidthOnFinish() {
  const previousSidebar = localStorage.getItem("veylo-sidebar-width");
  onTestFinished(() => {
    if (previousSidebar === null) localStorage.removeItem("veylo-sidebar-width");
    else localStorage.setItem("veylo-sidebar-width", previousSidebar);
  });
}

function stubVisualViewport() {
  const originalVv = Object.getOwnPropertyDescriptor(window, "visualViewport");
  const vvTarget = new EventTarget();
  let vvHeight = 844;
  let vvScale = 1;
  Object.defineProperty(vvTarget, "height", { get: () => vvHeight });
  Object.defineProperty(vvTarget, "scale", { get: () => vvScale });
  Object.defineProperty(window, "visualViewport", {
    configurable: true,
    value: vvTarget,
  });
  onTestFinished(() => {
    if (originalVv) {
      Object.defineProperty(window, "visualViewport", originalVv);
    } else {
      Reflect.deleteProperty(window, "visualViewport");
    }
  });
  return {
    resize(scale: number, height: number) {
      vvScale = scale;
      vvHeight = height;
      flushSync(() => {
        vvTarget.dispatchEvent(new Event("resize"));
      });
    },
  };
}

function sampleSpinnerTransformB(svg: SVGSVGElement, reducedMotion: boolean) {
  if (reducedMotion) return -1;
  const animation = svg.getAnimations().at(0);
  if (!animation) throw new Error("Missing sync animation");
  animation.pause();
  animation.currentTime = 250;
  const value = new DOMMatrixReadOnly(getComputedStyle(svg).transform).b;
  animation.play();
  return value;
}

function isCompletedAnimationValid(
  completedAnimation: string,
  spinningAnimation: string,
  reducedMotion: boolean,
  completeIcon: string,
) {
  if (reducedMotion || completeIcon === "note") {
    return completedAnimation === "none";
  }
  return completedAnimation !== "none" && completedAnimation !== spinningAnimation;
}

function checkTopbarLayout(
  elements: {
    header: Element;
    nav: Element;
    overflow: Element;
    sync: Element;
  },
  width: number,
) {
  const headerRect = elements.header.getBoundingClientRect();
  const navRect = elements.nav.getBoundingClientRect();
  const overflowRect = elements.overflow.getBoundingClientRect();
  const syncRect = elements.sync.getBoundingClientRect();
  const currentRect = elements.nav.querySelector('[aria-current="page"]')?.getBoundingClientRect();
  const announcements = Array.from(elements.header.querySelectorAll("output")).map((element) => ({
    rect: element.getBoundingClientRect(),
    position: getComputedStyle(element).position,
  }));
  const checks = {
    currentVisible: !!currentRect && currentRect.width > 0,
    currentInside: !!currentRect && currentRect.right <= navRect.right + 1,
    overflowSeparate: !!currentRect && overflowRect.right <= currentRect.left,
    syncInside: syncRect.right <= headerRect.right,
    separate: syncRect.top >= navRect.bottom || syncRect.left >= navRect.right,
    noHorizontalScroll: document.documentElement.scrollWidth <= window.innerWidth,
    announcementsInside: announcements.every(
      ({ rect }) => rect.left >= 0 && rect.right <= window.innerWidth,
    ),
  };
  if (Object.values(checks).every(Boolean)) return "";
  return JSON.stringify({
    width,
    checks,
    headerRect,
    navRect,
    overflowRect,
    syncRect,
    currentRect,
    scrollWidth: document.documentElement.scrollWidth,
    announcements,
  });
}

it("updates page selection without rendering the workspace selector again", () => {
  const { items } = mountWorkspace();
  for (const item of items.slice(10, 20)) flushSync(() => useVault.setState({ selected: item.id }));
  const selectorRenders = vi.mocked(WorkspaceSwitcher).mock.calls.length;
  expect(container.querySelector("article")?.textContent).toBe("Page 19");
  expect(container.querySelector('[aria-current="page"]')?.textContent).toContain("Page 19");
  expect(selectorRenders).toBe(0);
});
it("keeps the workspace selector subscribed to workspace changes", () => {
  mountWorkspace();
  const id = crypto.randomUUID();
  flushSync(() =>
    useVault.setState({
      workspaceId: id,
      workspaces: [{ id, ownerId: id, metadata: null, name: "Updated workspace" }],
    }),
  );
  expect(
    container.querySelector('button[aria-label^="ワークスペースを切り替え"]')?.textContent,
  ).toContain("Updated workspace");
});
it("avoids repeated drop indicator renders while preserving placement changes", async () => {
  const { durations } = mountWorkspace();
  const links = container.querySelectorAll<HTMLButtonElement>('[data-testid="page-link"]');
  const target = links[1];
  const transfer = new DataTransfer();
  flushSync(() =>
    links[0].dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: transfer })),
  );
  expect(links[0].dataset.dragging).toBe("true");
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  durations.length = 0;
  const hover = async (clientY: number) => {
    target.dispatchEvent(
      new DragEvent("dragover", {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
        clientY,
      }),
    );
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  };
  for (let i = 0; i < 10; i++) await hover(target.getBoundingClientRect().top);
  expect(target.dataset.drop).toBe("before");
  expect(durations.length).toBeLessThan(10);
  const commits = durations.length;
  await hover(target.getBoundingClientRect().bottom);
  expect(target.dataset.drop).toBe("after");
  expect(durations.length).toBeGreaterThan(commits);
});
it("avoids re-rendering workspace selector, sidebar, page tree, and document on body-only updates", () => {
  const { items, durations } = mountWorkspace();
  for (let index = 0; index < 10; index++) {
    const updated = patchItemAt(items, 3, {
      blocks: [{ type: "paragraph", content: `Autosave ${index}` }],
    });
    flushSync(() => useVault.setState({ items: updated }));
  }
  expect(vi.mocked(WorkspaceSwitcher).mock.calls).toHaveLength(0);
  expect(counters.sidebar).toBe(0);
  expect(counters.pageTree).toBe(0);
  expect(counters.document).toBe(0);
  expect(durations).toHaveLength(0);
});
it("keeps body search and sidebar tags reactive after body and tag updates", async () => {
  const { items } = mountWorkspace();
  await page.getByRole("button", { name: "検索", exact: true }).click();
  const search = page.getByLabelText("ページを検索");
  await search.fill("UniqueSearchToken");
  await expect.element(page.getByText("見つかりませんでした")).toBeVisible();
  const withBody = patchItemAt(items, 0, {
    blocks: [{ type: "paragraph", content: "UniqueSearchToken" }],
  });
  flushSync(() => useVault.setState({ items: withBody }));
  await expect.element(page.getByRole("button", { name: /Page 0/ })).toBeVisible();
  await search.fill("");
  const withTag = patchItemAt(withBody, 0, { tags: ["urgent-audit"] });
  flushSync(() => useVault.setState({ items: withTag }));
  await page.getByRole("button", { name: "タグ", exact: true }).click();
  await page.getByRole("option", { name: "urgent-audit", exact: true }).click();
  await expect.element(page.getByRole("button", { name: /Page 0/ })).toBeVisible();
  await expect.element(page.getByRole("button", { name: /Page 1/ })).not.toBeInTheDocument();
});
it("keeps sync details accessible while only allowing available actions", async () => {
  mountWorkspace();
  const trigger = page.getByTestId("sync-status-button");
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "同期ステータス" });
  const action = dialog.getByRole("button", { name: "今すぐ同期" });
  flushSync(() => useVault.setState({ accountKind: "local", pending: 2 }));
  await expect.element(trigger).toHaveAccessibleName("この端末に保存");
  await expect.element(dialog).toBeVisible();
  await expect.element(action).not.toBeInTheDocument();
  const onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  onTestFinished(() => onlineSpy.mockRestore());
  flushSync(() => {
    useVault.setState({
      session: { userId: crypto.randomUUID(), deviceId: crypto.randomUUID(), approved: true },
      unsaved: 0,
    });
    window.dispatchEvent(new Event("offline"));
  });
  await expect.element(dialog.getByText("オフライン", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("2件の未同期", { exact: true })).toBeVisible();
  await expect.element(action).not.toBeInTheDocument();
  onlineSpy.mockReturnValue(true);
  flushSync(() => window.dispatchEvent(new Event("online")));
  await expect.element(action).toBeEnabled();
});

it.for([
  {
    active: { syncStatus: "この端末に保存", unsaved: 1, pending: 0 },
    activeLabel: "この端末に保存しています…",
    complete: { syncStatus: "この端末に保存", unsaved: 0, pending: 0 },
    completeIcon: "note",
  },
  {
    active: { syncStatus: "同期しています…", unsaved: 0, pending: 2 },
    activeLabel: "同期しています…",
    complete: { syncStatus: "同期済み", unsaved: 0, pending: 0 },
    completeIcon: "check",
  },
])("shows icon-only progress and completion for $activeLabel", async (status) => {
  mountWorkspace();
  const trigger = page.getByTestId("sync-status-button");
  flushSync(() => useVault.setState(status.active));
  const syncing = trigger.element();
  const svg = syncing.querySelector("svg");
  assert(svg);
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const spinningAnimation = getComputedStyle(svg).animationName;
  expect(spinningAnimation === "none").toBe(reducedMotion);
  expect(sampleSpinnerTransformB(svg, reducedMotion)).toBeLessThan(0);
  expect(syncing.textContent).toBe("");
  expect(syncing.getAttribute("title")).toBe(status.activeLabel);
  await expect.element(trigger).toHaveAccessibleName(status.activeLabel);
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "同期ステータス" });
  await expect.element(dialog.getByText(status.activeLabel, { exact: true })).toBeVisible();
  flushSync(() => useVault.setState(status.complete));
  expect(trigger.element().textContent).toBe("");
  const completedAnimation = getComputedStyle(svg).animationName;
  expect(
    isCompletedAnimationValid(
      completedAnimation,
      spinningAnimation,
      reducedMotion,
      status.completeIcon,
    ),
  ).toBe(true);
  expect(trigger.element().getAttribute("title")).toBe(status.complete.syncStatus);
  expect(trigger.element().getAttribute("data-sync-icon")).toBe(status.completeIcon);
  await expect.element(trigger).toHaveAccessibleName(status.complete.syncStatus);
  await expect.element(dialog.getByText(status.complete.syncStatus, { exact: true })).toBeVisible();
});

it("keeps the conflict button at least 44px tall inside the compact sync popover", async () => {
  restoreViewportOnFinish();
  await page.viewport(390, 844);
  const panel = vi.fn();
  useVault.setState({ phase: "open", items: [createItem()] });
  flushSync(() =>
    root.render(createElement(Workspace, { dark: false, toggleDark: () => {}, panel })),
  );
  flushSync(() => useVault.setState({ conflicts: 2 }));
  const syncTrigger = page.getByTestId("sync-status-button");
  await syncTrigger.click();
  const conflictButton = container.querySelector<HTMLButtonElement>(
    '[role="dialog"][aria-label="同期ステータス"] button',
  );
  expect(conflictButton?.textContent).toBe("2件の競合");
  expect(conflictButton?.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  await page.getByRole("button", { name: "2件の競合", exact: true }).click();
  await expect
    .element(page.getByRole("dialog", { name: "同期ステータス" }))
    .not.toBeInTheDocument();
  expect(panel).toHaveBeenCalledWith("conflicts", { origin: syncTrigger.element() });
});

it("passes the desktop conflict chip as the focus return origin", async () => {
  restoreViewportOnFinish();
  await page.viewport(1280, 900);
  const panel = vi.fn();
  useVault.setState({ phase: "open", items: [createItem()], conflicts: 1 });
  flushSync(() =>
    root.render(createElement(Workspace, { dark: false, toggleDark: () => {}, panel })),
  );
  const chip = page.getByRole("button", { name: "1件の競合", exact: true });
  await chip.click();
  expect(panel).toHaveBeenCalledWith("conflicts", { origin: chip.element() });
});

it("navigates the complete page hierarchy when breadcrumbs overflow", async () => {
  restoreViewportOnFinish();
  await page.viewport(1440, 900);
  const { items } = mountWorkspace();
  const titles = ["Root page", "Parent page", "Child page", "Current page"];
  const chain = buildPageChain(items, titles);
  flushSync(() => useVault.setState({ items: chain, selected: chain[3].id }));
  const nav = page.getByRole("navigation", { name: "パンくずリスト" });
  await expect.element(nav.getByRole("button", { name: "Root page" })).toBeVisible();
  await expect.element(nav.getByRole("button", { name: "Parent page" })).toBeVisible();
  await expect.element(nav.getByRole("button", { name: "Child page" })).toBeVisible();
  const inline = nav.getByRole("list");
  expect(Array.from(inline.element().children, (element) => element.textContent)).toEqual(titles);
  const rootButton = nav.getByRole("button", { name: "Root page" });
  const privacy = page.getByTestId("breadcrumbs").getByRole("button", { name: "プライベート" });
  privacy.element().focus();
  await userEvent.keyboard("{Tab}");
  await expect.element(rootButton).toHaveFocus();
  const renamed = patchItemById(chain, chain[1].id, { title: "Updated parent" });
  flushSync(() => useVault.setState({ items: renamed }));
  await expect.element(nav.getByRole("button", { name: "Updated parent" })).toBeVisible();
  await expect.element(rootButton).toHaveFocus();
  flushSync(() => useVault.setState({ items: chain }));
  await expect.element(rootButton).toHaveFocus();
  await page.viewport(420, 844);
  const overflow = nav.getByRole("button", { name: "ページ階層をすべて表示" });
  await expect.element(overflow).toBeVisible();
  await expect.element(rootButton).toBeVisible();
  await expect.element(rootButton).toHaveFocus();

  // Force an actual removal on resize rather than assuming that overflow hides the root.
  await page.viewport(1440, 900);
  const longRootTitle = "Long root page ".repeat(5).trim();
  const longRootChain = patchItemById(chain, chain[0].id, { title: longRootTitle });
  flushSync(() => useVault.setState({ items: longRootChain }));
  const longRoot = nav.getByRole("button", { name: longRootTitle, exact: true });
  await expect.element(longRoot).toHaveFocus();
  expect(longRoot.element().getBoundingClientRect().width).toBeGreaterThan(320);
  const focusedRoot = longRoot.element();
  await page.viewport(320, 844);
  await expect.element(overflow).toBeVisible();
  await expect.poll(() => focusedRoot.isConnected).toBe(false);
  await expect.element(inline.getByText("Current page", { exact: true })).toHaveFocus();

  flushSync(() => useVault.setState({ items: chain }));
  await page.viewport(390, 844);
  await expect.element(overflow).toBeVisible();
  overflow.element().focus();
  await userEvent.keyboard("{Enter}");
  const dialog = page.getByRole("dialog", { name: "ページ階層" });
  await expect.element(dialog).toBeVisible();
  const list = dialog.getByRole("list").element();
  expect(Array.from(list.children, (element) => element.textContent)).toEqual(titles);
  const popupRoot = dialog.getByRole("button", { name: "Root page" });
  await expect.element(popupRoot).toHaveFocus();
  await userEvent.keyboard("{Tab}");
  await expect.element(dialog.getByRole("button", { name: "Parent page" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();
  expect(useVault.getState().selected).toBe(chain[1].id);
  await expect.element(inline.getByText("Parent page", { exact: true })).toHaveFocus();
  flushSync(() => useVault.setState({ selected: chain[3].id }));
  await expect.element(overflow).toBeVisible();
  overflow.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(popupRoot).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).not.toBeInTheDocument();
  expect(useVault.getState().selected).toBe(chain[0].id);
  await expect.element(inline.getByText("Root page", { exact: true })).toHaveFocus();
  flushSync(() => useVault.setState({ selected: chain[2].id }));
  await page.viewport(1440, 900);
  await expect.element(nav.getByRole("button", { name: "Root page" })).toBeVisible();
  await expect.element(overflow).not.toBeInTheDocument();
  flushSync(() =>
    useVault.setState({
      items: patchItemById(chain, chain[1].id, { title: "Renamed parent", parentId: null }),
    }),
  );
  await expect.element(nav.getByRole("button", { name: "Renamed parent" })).toBeVisible();
  expect(Array.from(inline.element().children, (element) => element.textContent)).toEqual([
    "Renamed parent",
    "Child page",
  ]);
  privacy.element().focus();
  await userEvent.keyboard("{Tab}");
  await expect.element(nav.getByRole("button", { name: "Renamed parent" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(useVault.getState().selected).toBe(chain[1].id);
  await expect.element(inline.getByText("Renamed parent", { exact: true })).toHaveFocus();
});

it("keeps breadcrumbs and sync actions usable at the desktop breakpoint with warnings", async () => {
  restoreViewportOnFinish();
  restoreSidebarWidthOnFinish();
  const warning = "未認証の更新があります。所有者に確認してください";
  await page.viewport(961, 900);
  const { items } = mountWorkspace();
  const chain = buildPageChain(
    items,
    Array.from({ length: 4 }, (_, index) => `階層 ${index} ${"長いページ名".repeat(12)}`),
  );
  flushSync(() =>
    useVault.setState({ items: chain, selected: chain[3].id, syncStatus: warning, conflicts: 3 }),
  );
  const resize = page.getByRole("separator", { name: "サイドバーの幅を変更" });
  resize.element().focus();
  await userEvent.keyboard("{End}");
  expect(resize.element().getAttribute("aria-valuenow")).toBe(
    resize.element().getAttribute("aria-valuemax"),
  );
  const header = page.getByTestId("topbar");
  const nav = page.getByRole("navigation", { name: "パンくずリスト" });
  const overflow = nav.getByRole("button", { name: "ページ階層をすべて表示" });
  const sync = page.getByTestId("sync-status-button");
  const conflict = page.getByRole("button", { name: "3件の競合" });

  // Desktop (> 960px): conflict chip is visible directly in topbar.
  await page.viewport(961, 900);
  await expect.element(overflow).toBeVisible();
  await expect
    .poll(() =>
      checkTopbarLayout(
        {
          header: header.element(),
          nav: nav.element(),
          overflow: overflow.element(),
          sync: sync.element(),
        },
        961,
      ),
    )
    .toBe("");
  await expect.element(conflict).toBeVisible();
  await overflow.click();
  const desktopHierarchy = page.getByRole("dialog", { name: "ページ階層" });
  await expect
    .element(desktopHierarchy.getByRole("button", { name: chain[0].title }))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(desktopHierarchy).not.toBeInTheDocument();
  await sync.click();
  const desktopStatus = page.getByRole("dialog", { name: "同期ステータス" });
  await expect.element(desktopStatus.getByText(warning, { exact: true })).toBeVisible();
  const desktopStatusElement = desktopStatus.element();
  await userEvent.keyboard("{Escape}");
  await expect.element(sync).toHaveAttribute("aria-expanded", "false");
  await expect.element(sync).toHaveFocus();
  await expect.poll(() => desktopStatusElement.isConnected).toBe(false);
  await expect.element(desktopStatus).not.toBeInTheDocument();

  // Compact (<= 960px): conflict button lives inside the sync status dialog.
  for (const width of [960, 320]) {
    await page.viewport(width, 900);
    await expect.element(overflow).toBeVisible();
    await expect
      .poll(() =>
        checkTopbarLayout(
          {
            header: header.element(),
            nav: nav.element(),
            overflow: overflow.element(),
            sync: sync.element(),
          },
          width,
        ),
      )
      .toBe("");
    await overflow.click();
    const hierarchy = page.getByRole("dialog", { name: "ページ階層" });
    await expect.element(hierarchy.getByRole("button", { name: chain[0].title })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(hierarchy).not.toBeInTheDocument();
    await sync.click();
    const status = page.getByRole("dialog", { name: "同期ステータス" });
    await expect.element(status.getByText(warning, { exact: true })).toBeVisible();
    await expect.element(conflict).toBeVisible();
    const statusElement = status.element();
    await userEvent.keyboard("{Escape}");
    await expect.element(sync).toHaveAttribute("aria-expanded", "false");
    await expect.element(sync).toHaveFocus();
    await expect.poll(() => statusElement.isConnected).toBe(false);
    await expect.element(status).not.toBeInTheDocument();
  }
});

it("restores focus only when a focused breadcrumb disappears from a surviving navigation", async () => {
  const parent = { ...createItem(), title: "Ancestor" };
  const child = { ...createItem(parent.id), title: "Current" };
  const outside = document.createElement("button");
  outside.textContent = "Outside navigation";
  document.body.insertBefore(outside, container);
  onTestFinished(() => outside.remove());
  outside.focus();
  useVault.setState({ items: [parent, child], selected: child.id });
  flushSync(() =>
    root.render(
      createElement(StrictMode, null, createElement(PageBreadcrumbs, { choose: () => {} })),
    ),
  );
  const nav = page.getByRole("navigation", { name: "パンくずリスト" });
  const ancestor = nav.getByRole("button", { name: "Ancestor" });
  await expect.element(ancestor).toBeVisible();
  expect(outside).toHaveFocus();
  await userEvent.keyboard("{Tab}");
  await expect.element(ancestor).toHaveFocus();
  flushSync(() => useVault.setState({ items: [{ ...child, parentId: null }] }));
  const current = nav.getByRole("list").getByText("Current", { exact: true });
  await expect.element(current).toHaveFocus();

  outside.focus();
  flushSync(() => useVault.setState({ items: [parent, child] }));
  await expect.element(ancestor).toBeVisible();
  expect(outside).toHaveFocus();
  await userEvent.keyboard("{Tab}");
  await expect.element(ancestor).toHaveFocus();
  const focused = vi.fn();
  current.element().addEventListener("focus", focused);
  flushSync(() => root.render(null));
  expect(focused).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(document.body);
});

it("hides reorder alternatives and keyboard reordering in a viewer workspace", async () => {
  const { items } = mountWorkspace();
  const id = crypto.randomUUID();
  flushSync(() =>
    useVault.setState({
      workspaceId: id,
      workspaces: [{ id, ownerId: id, metadata: null, name: "Viewer", role: "viewer" }],
    }),
  );
  const nav = page.getByRole("navigation", { name: "ページ一覧" });
  await expect
    .element(nav.getByRole("button", { name: "選択ページの並べ替え" }))
    .not.toBeInTheDocument();
  const current = nav.getByRole("button", { name: /Page 3$/ });
  await expect.element(current).toHaveAttribute("draggable", "false");
  current.element().focus();
  await userEvent.keyboard("{Alt>}{ArrowDown}{/Alt}");
  expect(useVault.getState().items).toEqual(items);
});

it("announces connectivity and local save recovery outside the popover", async () => {
  const onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  onTestFinished(() => onlineSpy.mockRestore());
  mountWorkspace();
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
  mountWorkspace();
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
  mountWorkspace();
  flushSync(() =>
    useVault.setState({
      session: { userId: crypto.randomUUID(), deviceId: crypto.randomUUID(), approved: true },
      syncStatus: "同期済み",
    }),
  );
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
  mountWorkspace();
  flushSync(() =>
    useVault.setState({
      session: { userId: crypto.randomUUID(), deviceId: crypto.randomUUID(), approved: true },
      syncStatus: "同期済み",
    }),
  );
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

it("marks compact workspace with data-virtual-keyboard only when height shrinks relative to orientation baseline", async () => {
  restoreViewportOnFinish();
  // A viewport that starts short (e.g., split-screen) is not treated as an open keyboard.
  await page.viewport(390, 560);
  mountWorkspace();
  const workspace = page.getByTestId("workspace");
  await expect.element(workspace).not.toHaveAttribute("data-virtual-keyboard");

  // Full portrait height establishes a baseline; shrinking at the same width flags the keyboard.
  await page.viewport(390, 844);
  await expect.element(workspace).not.toHaveAttribute("data-virtual-keyboard");
  await page.viewport(390, 420);
  await expect.element(workspace).toHaveAttribute("data-virtual-keyboard", "true");

  // Closing the keyboard clears the attribute.
  await page.viewport(390, 844);
  await expect.element(workspace).not.toHaveAttribute("data-virtual-keyboard");

  // Rotating to landscape resets the baseline instead of flagging the shorter height.
  await page.viewport(844, 390);
  await expect.element(workspace).not.toHaveAttribute("data-virtual-keyboard");
});

it("normalizes visualViewport height by pinch-zoom scale before flagging data-virtual-keyboard", async () => {
  restoreViewportOnFinish();
  const viewport = stubVisualViewport();
  await page.viewport(390, 844);
  mountWorkspace();
  const workspace = page.getByTestId("workspace");
  await expect.element(workspace).not.toHaveAttribute("data-virtual-keyboard");

  // Pinch-zoom without keyboard (scale 2, height 422 -> normalized 844) must stay unset.
  viewport.resize(2, 422);
  await expect.element(workspace).not.toHaveAttribute("data-virtual-keyboard");

  // Pinch-zoom where scaled height exceeds innerHeight (scale 2, height 500 -> 1000 > 844)
  // must not inflate baseline.height and stick data-virtual-keyboard="true" after unzooming.
  viewport.resize(2, 500);
  await expect.element(workspace).not.toHaveAttribute("data-virtual-keyboard");

  viewport.resize(1, 844);
  await expect.element(workspace).not.toHaveAttribute("data-virtual-keyboard");

  // Keyboard opening while zoomed (scale 2, height 270 -> normalized 540) flags keyboard.
  viewport.resize(2, 270);
  await expect.element(workspace).toHaveAttribute("data-virtual-keyboard", "true");
});
