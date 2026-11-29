import { type ComponentProps, createElement, Profiler } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { useVault } from "@/application/vault.client";
import type * as DocumentModule from "@/ui/editor/document.client";
import type * as PageTreeModule from "@/ui/pages/page-tree.client";
import type * as SidebarModule from "@/ui/pages/sidebar.client";
import { SearchSelect } from "@/ui/primitives/select.client";
import type * as Selectors from "@/ui/primitives/select.client";
import Workspace from "@/ui/workspaces/workspace.client";
import { createItem } from "@veylo/core";
const counters = vi.hoisted(() => ({
  document: 0,
  pageTree: 0,
  sidebar: 0,
}));
vi.mock("@/ui/primitives/select.client", async (importOriginal) => {
  const original = await importOriginal<typeof Selectors>();
  return {
    ...original,
    SearchSelect: vi.fn((props: ComponentProps<typeof original.SearchSelect>) =>
      createElement(original.SearchSelect, props),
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
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  useVault.reset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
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
  vi.mocked(SearchSelect).mockClear();
  counters.document = 0;
  counters.pageTree = 0;
  counters.sidebar = 0;
  durations.length = 0;
  return { items, durations };
}
it("updates page selection without rendering the workspace selector again", () => {
  const { items } = mountWorkspace();
  for (const item of items.slice(10, 20)) flushSync(() => useVault.setState({ selected: item.id }));
  const selectorRenders = vi.mocked(SearchSelect).mock.calls.length;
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
    const updated = items.map((entry, idx) =>
      idx === 3
        ? { ...entry, blocks: [{ type: "paragraph", content: `Autosave ${index}` }] }
        : entry,
    );
    flushSync(() => useVault.setState({ items: updated }));
  }
  expect(vi.mocked(SearchSelect).mock.calls.length).toBe(0);
  expect(counters.sidebar).toBe(0);
  expect(counters.pageTree).toBe(0);
  expect(counters.document).toBe(0);
  expect(durations.length).toBe(0);
});
it("keeps body search and sidebar tags reactive after body and tag updates", async () => {
  const { items } = mountWorkspace();
  const search = page.getByLabelText("ページを検索");
  await search.fill("UniqueSearchToken");
  await expect.element(page.getByText("見つかりませんでした")).toBeVisible();
  const withBody = items.map((entry, idx) =>
    idx === 0 ? { ...entry, blocks: [{ type: "paragraph", content: "UniqueSearchToken" }] } : entry,
  );
  flushSync(() => useVault.setState({ items: withBody }));
  await expect.element(page.getByRole("button", { name: /Page 0/ })).toBeVisible();
  await search.fill("");
  const withTag = withBody.map((entry, idx) =>
    idx === 0 ? { ...entry, tags: ["urgent-audit"] } : entry,
  );
  flushSync(() => useVault.setState({ items: withTag }));
  await page.getByRole("button", { name: /urgent-audit/ }).click();
  await expect.element(page.getByRole("button", { name: /Page 0/ })).toBeVisible();
  await expect.element(page.getByRole("button", { name: /Page 1/ })).not.toBeInTheDocument();
});
it("keeps sync details accessible while only allowing available actions", async () => {
  mountWorkspace();
  const trigger = page.getByTestId("sync-status-button");
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "同期ステータス" });
  const action = dialog.getByRole("button", { name: "今すぐ同期" });
  await expect.element(dialog).toBeVisible();
  await expect.element(action).not.toBeInTheDocument();
  const onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  try {
    flushSync(() => {
      useVault.setState({
        session: { userId: crypto.randomUUID(), deviceId: crypto.randomUUID(), approved: true },
        unsaved: 0,
      });
      window.dispatchEvent(new Event("offline"));
    });
    await expect.element(dialog.getByText("オフライン", { exact: true })).toBeVisible();
    await expect.element(action).not.toBeInTheDocument();
    onlineSpy.mockReturnValue(true);
    flushSync(() => window.dispatchEvent(new Event("online")));
    await expect.element(action).toBeEnabled();
  } finally {
    onlineSpy.mockRestore();
  }
});

it("shows only the local save icon with accessible status details", async () => {
  mountWorkspace();
  flushSync(() => useVault.setState({ syncStatus: "この端末に保存", pending: 0 }));
  const trigger = page.getByTestId("sync-status-button");
  expect(trigger.element().textContent).toBe("");
  expect(trigger.element().getAttribute("title")).toBe("この端末に保存");
  expect(trigger.element().getAttribute("data-sync-icon")).toBe("note");
  await trigger.click();
  await expect
    .element(page.getByRole("dialog", { name: "同期ステータス" }).getByText("この端末に保存"))
    .toBeVisible();
});

it("animates active synchronization and replaces it with an icon-only completion status", async () => {
  mountWorkspace();
  const trigger = page.getByTestId("sync-status-button");
  flushSync(() => useVault.setState({ syncStatus: "同期しています…", pending: 2 }));
  const syncing = trigger.element();
  const svg = syncing.querySelector("svg");
  if (!svg) throw new Error("Missing sync icon");
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const spinningAnimation = getComputedStyle(svg).animationName;
  expect(spinningAnimation === "none").toBe(reducedMotion);
  expect(syncing.textContent).toBe("");
  expect(syncing.getAttribute("title")).toBe("同期しています…");
  expect(syncing.getAttribute("data-spinning")).toBe("true");
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "同期ステータス" });
  await expect.element(dialog.getByText("同期しています…", { exact: true })).toBeVisible();
  flushSync(() => useVault.setState({ syncStatus: "同期済み", pending: 0 }));
  expect(trigger.element().textContent).toBe("");
  const completedAnimation = getComputedStyle(svg).animationName;
  expect(completedAnimation === "none").toBe(reducedMotion);
  if (!reducedMotion) expect(completedAnimation).not.toBe(spinningAnimation);
  expect(trigger.element().getAttribute("title")).toBe("同期済み");
  expect(trigger.element().getAttribute("data-sync-icon")).toBe("check");
  expect(trigger.element().getAttribute("data-spinning")).toBe("false");
  await expect.element(dialog.getByText("同期済み", { exact: true })).toBeVisible();
});

it("keeps the conflict button at least 44px tall inside the compact sync popover", async () => {
  const previousWidth = window.innerWidth;
  const previousHeight = window.innerHeight;
  await page.viewport(390, 844);
  try {
    mountWorkspace();
    flushSync(() => useVault.setState({ conflicts: 2 }));
    await page.getByRole("button", { name: /^同期ステータス/ }).click();
    const conflictButton = container.querySelector<HTMLButtonElement>(
      '[role="dialog"][aria-label="同期ステータス"] button',
    );
    expect(conflictButton?.textContent).toBe("2件の競合");
    expect(conflictButton?.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  } finally {
    await page.viewport(previousWidth, previousHeight);
  }
});
