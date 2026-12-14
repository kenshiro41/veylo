import { createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import * as VaultModule from "@/application/vault.client";
import Workspace from "@/ui/workspaces/workspace.client";
import { createItem } from "@veylo/core";
import css from "@/styles.css?inline";
import styles from "@/ui/workspaces/workspace.module.css";

const { useVault } = VaultModule;

vi.mock("@/ui/editor/document.client", () => ({
  default: ({ item }: { item?: { title: string } }) =>
    createElement(
      "article",
      { "data-testid": "mock-document" },
      createElement("h1", null, item?.title ?? ""),
      createElement(
        "div",
        {
          "data-testid": "horizontal-scroller",
          style: { width: "200px", overflowX: "auto", whiteSpace: "nowrap" },
        },
        createElement(
          "div",
          { style: { width: "600px", height: "40px" } },
          "Horizontal table or code block content",
        ),
      ),
      createElement("p", { "data-testid": "selectable-text" }, "Selectable paragraph text"),
    ),
}));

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
  vi.restoreAllMocks();
});

function mountWorkspace(props: { overlayBusy?: boolean } = {}) {
  const items = [
    { ...createItem(), title: "First page" },
    { ...createItem(), title: "Second page" },
  ];
  useVault.setState({ phase: "open", items, selected: items[0].id });
  flushSync(() =>
    root.render(
      createElement(Workspace, {
        dark: false,
        toggleDark: () => {},
        panel: () => {},
        overlayBusy: props.overlayBusy,
      }),
    ),
  );
  return { items };
}

function dispatchTouchPointer(
  target: EventTarget,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  init: {
    pointerId?: number;
    clientX: number;
    clientY: number;
    isPrimary?: boolean;
    pointerType?: string;
  },
) {
  const event = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: init.pointerId ?? 1,
    pointerType: init.pointerType ?? "touch",
    isPrimary: init.isPrimary ?? true,
    clientX: init.clientX,
    clientY: init.clientY,
  });
  target.dispatchEvent(event);
}

it("opens and closes the existing sidebar dialog via touch swipe in compact view with finger preview", async () => {
  const prevW = window.innerWidth;
  const prevH = window.innerHeight;
  await page.viewport(390, 844);
  try {
    mountWorkspace();
    const workspace = container.querySelector<HTMLDivElement>('[data-testid="workspace"]');
    const main = container.querySelector<HTMLElement>("main");
    if (!workspace || !main) throw new Error("Missing workspace elements");

    const sidebar = page.getByTestId("sidebar");
    await expect.element(sidebar).not.toBeVisible();
    expect(container.querySelectorAll('[data-testid="sidebar"]')).toHaveLength(1);

    // Swipe right from left edge (slightly inset to avoid OS back zone)
    dispatchTouchPointer(main, "pointerdown", { clientX: 24, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 50, clientY: 302 });
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!reducedMotion) {
      expect(workspace.classList.contains(styles.swipingOpen)).toBe(true);
      expect(workspace.style.getPropertyValue("--sidebar-swipe-x")).not.toBe("");
    }
    dispatchTouchPointer(window, "pointermove", { clientX: 160, clientY: 304 });
    dispatchTouchPointer(window, "pointerup", { clientX: 160, clientY: 304 });

    await expect.element(sidebar).toBeVisible();
    await expect.element(sidebar).toHaveAttribute("aria-modal", "true");
    await expect.element(page.getByRole("button", { name: "メニューを閉じる" })).toHaveFocus();
    expect(workspace.classList.contains(styles.swipingOpen)).toBe(false);
    expect(workspace.classList.contains(styles.swipingClose)).toBe(false);
    expect(container.querySelectorAll('[data-testid="sidebar"]')).toHaveLength(1);

    // Swipe left on open sidebar to close
    const sidebarEl = sidebar.element();
    dispatchTouchPointer(sidebarEl, "pointerdown", { clientX: 240, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 210, clientY: 302 });
    if (!reducedMotion) {
      expect(workspace.classList.contains(styles.swipingClose)).toBe(true);
    }
    dispatchTouchPointer(window, "pointermove", { clientX: 100, clientY: 304 });
    dispatchTouchPointer(window, "pointerup", { clientX: 100, clientY: 304 });

    await expect.element(sidebar).not.toBeVisible();
    expect(workspace.classList.contains(styles.swipingOpen)).toBe(false);
    expect(workspace.classList.contains(styles.swipingClose)).toBe(false);

    // Existing button and Escape still work
    await page.getByRole("button", { name: "メニュー", exact: true }).click();
    await expect.element(sidebar).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(sidebar).not.toBeVisible();
  } finally {
    await page.viewport(prevW, prevH);
  }
});

it("respects prefers-reduced-motion by skipping drag transform preview while still opening", async () => {
  const prevW = window.innerWidth;
  const prevH = window.innerHeight;
  await page.viewport(390, 844);
  const originalMatchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
    const result = originalMatchMedia(query);
    if (query === "(prefers-reduced-motion: reduce)") {
      Object.defineProperty(result, "matches", { value: true, configurable: true });
    }
    return result;
  });
  try {
    mountWorkspace();
    const workspace = container.querySelector<HTMLDivElement>('[data-testid="workspace"]');
    const main = container.querySelector<HTMLElement>("main");
    if (!workspace || !main) throw new Error("Missing workspace elements");

    dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 140, clientY: 300 });
    expect(workspace.classList.contains(styles.swipingOpen)).toBe(false);
    expect(workspace.classList.contains(styles.swipingClose)).toBe(false);
    expect(workspace.style.getPropertyValue("--sidebar-swipe-x")).toBe("");
    dispatchTouchPointer(window, "pointerup", { clientX: 140, clientY: 300 });

    await expect.element(page.getByTestId("sidebar")).toBeVisible();
  } finally {
    await page.viewport(prevW, prevH);
  }
});

it("avoids conflicts with mouse pointers, non-edge starts, vertical scroll, horizontal scrollers, multi-touch, text selection, IME, and modals", async () => {
  const prevW = window.innerWidth;
  const prevH = window.innerHeight;
  await page.viewport(390, 844);
  try {
    mountWorkspace();
    const workspace = container.querySelector<HTMLDivElement>('[data-testid="workspace"]');
    const main = container.querySelector<HTMLElement>("main");
    const scroller = container.querySelector<HTMLDivElement>('[data-testid="horizontal-scroller"]');
    const paragraph = container.querySelector<HTMLParagraphElement>(
      '[data-testid="selectable-text"]',
    );
    if (!workspace || !main || !scroller || !paragraph) throw new Error("Missing elements");
    const sidebar = page.getByTestId("sidebar");

    // Mouse pointer does not open
    dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300, pointerType: "mouse" });
    dispatchTouchPointer(window, "pointermove", {
      clientX: 180,
      clientY: 300,
      pointerType: "mouse",
    });
    dispatchTouchPointer(window, "pointerup", { clientX: 180, clientY: 300, pointerType: "mouse" });
    await expect.element(sidebar).not.toBeVisible();

    // Non-edge start does not open
    dispatchTouchPointer(main, "pointerdown", { clientX: 120, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 260, clientY: 300 });
    dispatchTouchPointer(window, "pointerup", { clientX: 260, clientY: 300 });
    await expect.element(sidebar).not.toBeVisible();

    // Vertical scroll does not open
    dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 30, clientY: 340 });
    dispatchTouchPointer(window, "pointermove", { clientX: 180, clientY: 360 });
    dispatchTouchPointer(window, "pointerup", { clientX: 180, clientY: 360 });
    await expect.element(sidebar).not.toBeVisible();

    // Horizontally scrolled container blocks open swipe
    scroller.scrollLeft = 80;
    dispatchTouchPointer(scroller, "pointerdown", { clientX: 20, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 180, clientY: 300 });
    dispatchTouchPointer(window, "pointerup", { clientX: 180, clientY: 300 });
    await expect.element(sidebar).not.toBeVisible();
    scroller.scrollLeft = 0;

    // Multi-touch aborts in-progress swipe
    dispatchTouchPointer(main, "pointerdown", { pointerId: 1, clientX: 20, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { pointerId: 1, clientX: 80, clientY: 300 });
    dispatchTouchPointer(main, "pointerdown", {
      pointerId: 2,
      clientX: 200,
      clientY: 300,
      isPrimary: false,
    });
    expect(workspace.classList.contains(styles.swipingOpen)).toBe(false);
    expect(workspace.classList.contains(styles.swipingClose)).toBe(false);
    dispatchTouchPointer(window, "pointerup", { pointerId: 1, clientX: 180, clientY: 300 });
    dispatchTouchPointer(window, "pointerup", {
      pointerId: 2,
      clientX: 200,
      clientY: 300,
      isPrimary: false,
    });
    await expect.element(sidebar).not.toBeVisible();

    // Active text selection blocks open swipe
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 180, clientY: 300 });
    dispatchTouchPointer(window, "pointerup", { clientX: 180, clientY: 300 });
    await expect.element(sidebar).not.toBeVisible();
    selection?.removeAllRanges();

    // Active IME composition blocks open swipe
    window.dispatchEvent(new CompositionEvent("compositionstart"));
    dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 180, clientY: 300 });
    dispatchTouchPointer(window, "pointerup", { clientX: 180, clientY: 300 });
    await expect.element(sidebar).not.toBeVisible();
    window.dispatchEvent(new CompositionEvent("compositionend"));

    // Another open modal blocks open swipe
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    try {
      dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300 });
      dispatchTouchPointer(window, "pointermove", { clientX: 180, clientY: 300 });
      dispatchTouchPointer(window, "pointerup", { clientX: 180, clientY: 300 });
      await expect.element(sidebar).not.toBeVisible();
    } finally {
      modal.remove();
    }
  } finally {
    await page.viewport(prevW, prevH);
  }
});

it("discards transient swipe state on pointercancel, viewport resize, and works in read-only offline mode", async () => {
  const prevW = window.innerWidth;
  const prevH = window.innerHeight;
  await page.viewport(390, 844);
  const onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  try {
    mountWorkspace();
    const id = crypto.randomUUID();
    flushSync(() =>
      useVault.setState({
        workspaceId: id,
        workspaces: [{ id, ownerId: id, metadata: null, name: "Viewer", role: "viewer" }],
      }),
    );
    const workspace = container.querySelector<HTMLDivElement>('[data-testid="workspace"]');
    const main = container.querySelector<HTMLElement>("main");
    if (!workspace || !main) throw new Error("Missing elements");
    const sidebar = page.getByTestId("sidebar");

    // pointercancel clears preview and does not open
    dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 90, clientY: 300 });
    dispatchTouchPointer(window, "pointercancel", { clientX: 90, clientY: 300 });
    expect(workspace.classList.contains(styles.swipingOpen)).toBe(false);
    expect(workspace.classList.contains(styles.swipingClose)).toBe(false);
    await expect.element(sidebar).not.toBeVisible();

    // Viewport resize mid-swipe discards transient state and keeps PC resize handle intact
    dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 90, clientY: 300 });
    await page.viewport(1280, 900);
    expect(workspace.classList.contains(styles.swipingOpen)).toBe(false);
    expect(workspace.classList.contains(styles.swipingClose)).toBe(false);
    await expect
      .element(page.getByRole("separator", { name: "サイドバーの幅を変更" }))
      .toBeVisible();
    dispatchTouchPointer(window, "pointerup", { clientX: 180, clientY: 300 });

    // Back to compact view in read-only offline mode: swipe still opens sidebar
    await page.viewport(390, 844);
    await expect.element(page.getByRole("button", { name: "メニュー", exact: true })).toBeVisible();
    dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 160, clientY: 300 });
    dispatchTouchPointer(window, "pointerup", { clientX: 160, clientY: 300 });
    await expect.element(sidebar).toBeVisible();
  } finally {
    onlineSpy.mockRestore();
    await page.viewport(prevW, prevH);
  }
});
