import { createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import * as VaultModule from "@/application/vault.client";
import { SIDEBAR_SWIPE_LONG_PRESS_MS } from "@/ui/workspaces/sidebar-swipe-model";
import Workspace from "@/ui/workspaces/workspace.client";
import { createItem } from "@veylo/core";
import css from "@/styles.css?inline";
import styles from "@/ui/workspaces/workspace.module.css";

const { useVault } = VaultModule;

vi.mock("@/ui/editor/document.client", () => ({
  default: ({ item }: { item?: { title: string } }) =>
    createElement(
      "article",
      {
        "data-testid": "mock-document",
        style: { paddingInline: "12px", paddingTop: "12px" },
      },
      createElement(
        "button",
        {
          type: "button",
          "data-testid": "edge-icon-button",
          style: { width: "44px", height: "44px", display: "block" },
        },
        "📄",
      ),
      createElement("input", {
        type: "text",
        "data-testid": "edge-title-input",
        defaultValue: item?.title ?? "",
        style: { width: "100%", height: "40px", display: "block" },
      }),
      createElement(
        "div",
        {
          "data-testid": "horizontal-scroller",
          style: { width: "100%", overflowX: "auto", whiteSpace: "nowrap" },
        },
        createElement(
          "div",
          { style: { width: "600px", height: "44px" } },
          "Horizontal table or code block content",
        ),
      ),
      createElement("p", { "data-testid": "selectable-text" }, "Selectable paragraph text"),
      createElement("div", { style: { height: "1400px" } }, "Tall scrollable content"),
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

async function performRealTouchDrag(
  from: { x: number; y: number },
  to: { x: number; y: number },
  options: { steps?: number; holdBeforeMoveMs?: number } = {},
) {
  const steps = options.steps ?? 8;
  const session = cdp();
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: from.x, y: from.y, id: 1 }],
  });
  if (options.holdBeforeMoveMs) {
    await new Promise((resolve) => window.setTimeout(resolve, options.holdBeforeMoveMs));
  }
  for (let i = 1; i <= steps; i++) {
    const x = Math.round(from.x + ((to.x - from.x) * i) / steps);
    const y = Math.round(from.y + ((to.y - from.y) * i) / steps);
    await session.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x, y, id: 1 }],
    });
  }
  await session.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
}

async function performRealTouchPath(points: Array<{ x: number; y: number }>) {
  if (points.length === 0) return;
  const session = cdp();
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: points[0].x, y: points[0].y, id: 1 }],
  });
  for (const point of points.slice(1)) {
    await session.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: point.x, y: point.y, id: 1 }],
    });
  }
  await session.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
}

async function performRealTouchTap(point: { x: number; y: number }) {
  const session = cdp();
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: point.x, y: point.y, id: 1 }],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
}

async function performRealMouseClick(point: { x: number; y: number }) {
  const session = cdp();
  await session.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: point.x,
    y: point.y,
    button: "left",
    clickCount: 1,
  });
  await session.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: point.x,
    y: point.y,
    button: "left",
    clickCount: 1,
  });
}

async function performRealMouseDrag(from: { x: number; y: number }, to: { x: number; y: number }) {
  const session = cdp();
  await session.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: from.x,
    y: from.y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  for (let i = 1; i <= 4; i++) {
    await session.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: Math.round(from.x + ((to.x - from.x) * i) / 4),
      y: Math.round(from.y + ((to.y - from.y) * i) / 4),
      button: "left",
      buttons: 1,
    });
  }
  await session.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: to.x,
    y: to.y,
    button: "left",
    clickCount: 1,
  });
}

it("preserves real left-edge editor hit-testing, mouse clicks, taps, long-press, selection, and horizontal scroll while handling CDP touch edge swipe", async () => {
  const prevW = window.innerWidth;
  const prevH = window.innerHeight;
  await page.viewport(390, 844);
  try {
    mountWorkspace();
    const sidebar = page.getByTestId("sidebar");
    const main = container.querySelector<HTMLElement>("main");
    const iconButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="edge-icon-button"]',
    );
    const titleInput = container.querySelector<HTMLInputElement>(
      '[data-testid="edge-title-input"]',
    );
    const scroller = container.querySelector<HTMLDivElement>('[data-testid="horizontal-scroller"]');
    const paragraph = container.querySelector<HTMLParagraphElement>(
      '[data-testid="selectable-text"]',
    );
    if (!main || !iconButton || !titleInput || !scroller || !paragraph) {
      throw new Error("Missing elements");
    }

    // No fixed overlay element intercepts left-edge hit-testing
    expect(container.querySelector('[data-testid="sidebar-swipe-edge"]')).toBeNull();
    expect(getComputedStyle(main).touchAction).toBe("auto");
    await expect.element(sidebar).not.toBeVisible();

    // Real narrow-width mouse click & text drag selection at x=16 hit real elements directly
    const iconRect = iconButton.getBoundingClientRect();
    const titleRect = titleInput.getBoundingClientRect();
    const paragraphRect = paragraph.getBoundingClientRect();
    const iconEdgePoint = { x: Math.round(iconRect.left + 4), y: Math.round(iconRect.top + 20) };
    const titleEdgePoint = { x: Math.round(titleRect.left + 4), y: Math.round(titleRect.top + 20) };
    expect(iconEdgePoint.x).toBeLessThan(24);
    expect(titleEdgePoint.x).toBeLessThan(24);
    expect(document.elementFromPoint(iconEdgePoint.x, iconEdgePoint.y)).toBe(iconButton);
    expect(document.elementFromPoint(titleEdgePoint.x, titleEdgePoint.y)).toBe(titleInput);

    let iconClicks = 0;
    iconButton.addEventListener("click", () => {
      iconClicks += 1;
    });
    await performRealMouseClick(iconEdgePoint);
    expect(iconClicks).toBe(1);
    await performRealMouseClick(titleEdgePoint);
    expect(document.activeElement).toBe(titleInput);
    titleInput.blur();

    await performRealMouseDrag(
      {
        x: Math.round(paragraphRect.left + 2),
        y: Math.round(paragraphRect.top + paragraphRect.height / 2),
      },
      {
        x: Math.round(paragraphRect.left + 120),
        y: Math.round(paragraphRect.top + paragraphRect.height / 2),
      },
    );
    expect(window.getSelection()?.toString().length ?? 0).toBeGreaterThan(0);
    await expect.element(sidebar).not.toBeVisible();
    window.getSelection()?.removeAllRanges();

    // Real touch tap at x=16 hits real icon button & title input without opening sidebar
    await performRealTouchTap(iconEdgePoint);
    await expect.poll(() => iconClicks).toBe(2);
    await performRealTouchTap(titleEdgePoint);
    await expect.poll(() => document.activeElement).toBe(titleInput);
    titleInput.blur();
    await expect.element(sidebar).not.toBeVisible();

    // Real touch long-press at x=16 followed by drag does NOT open sidebar
    await performRealTouchDrag(
      { x: 16, y: 360 },
      { x: 180, y: 360 },
      { holdBeforeMoveMs: SIDEBAR_SWIPE_LONG_PRESS_MS + 40 },
    );
    await expect.element(sidebar).not.toBeVisible();

    // Real horizontal touch drag starting inside x=0..24px on a scrolled horizontal container scrolls it back and does NOT open sidebar
    const scrollerRect = scroller.getBoundingClientRect();
    const scrollerY = Math.round(scrollerRect.top + scrollerRect.height / 2);
    expect(scrollerRect.left).toBeLessThan(24);
    scroller.scrollLeft = 120;
    await performRealTouchDrag(
      { x: Math.round(scrollerRect.left + 4), y: scrollerY },
      { x: Math.round(scrollerRect.left + 160), y: scrollerY },
    );
    await expect.poll(() => scroller.scrollLeft).toBeLessThan(120);
    await expect.element(sidebar).not.toBeVisible();

    // Real horizontal touch drag leftward on unscrolled container scrolls horizontally
    scroller.scrollLeft = 0;
    await performRealTouchDrag(
      { x: Math.round(scrollerRect.left + 200), y: scrollerY },
      { x: Math.round(scrollerRect.left + 40), y: scrollerY },
    );
    await expect.poll(() => scroller.scrollLeft).toBeGreaterThan(0);
    await expect.element(sidebar).not.toBeVisible();

    // Real touch swipe from center does NOT open
    await performRealTouchDrag({ x: 160, y: 360 }, { x: 320, y: 360 });
    await expect.element(sidebar).not.toBeVisible();

    // Fine-step (5px increments, below 8px lock slop) real touch swipe right from left edge opens without UA pointercancel
    const fineRightSwipe = Array.from({ length: 27 }, (_, index) => ({
      x: 16 + index * 5,
      y: 360,
    }));
    await performRealTouchPath(fineRightSwipe);
    await expect.element(sidebar).toBeVisible();
    await expect.element(sidebar).toHaveAttribute("aria-modal", "true");
    expect(getComputedStyle(sidebar.element()).touchAction).toBe("pan-y pinch-zoom");
    const backdrop = container.querySelector<HTMLElement>('[data-backdrop="workspace-sidebar"]');
    if (!backdrop) throw new Error("Missing backdrop");
    expect(getComputedStyle(backdrop).touchAction).toBe("pan-y pinch-zoom");

    // Real touch swipe left on open sidebar closes it without UA pointercancel
    await performRealTouchDrag({ x: 240, y: 360 }, { x: 60, y: 360 });
    await expect.element(sidebar).not.toBeVisible();

    // Real vertical touch drag starting with 6px horizontal jitter still scrolls vertically and does NOT open
    window.scrollTo(0, 0);
    await performRealTouchPath([
      { x: 16, y: 500 },
      { x: 22, y: 501 },
      { x: 22, y: 460 },
      { x: 22, y: 400 },
      { x: 22, y: 320 },
      { x: 22, y: 240 },
    ]);
    await expect.element(sidebar).not.toBeVisible();
    await expect.poll(() => window.scrollY).toBeGreaterThan(0);
    window.scrollTo(0, 0);
  } finally {
    await page.viewport(prevW, prevH);
  }
});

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
    dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300 });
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
    await expect
      .element(page.getByRole("separator", { name: "サイドバーの幅を変更" }))
      .toBeVisible();
    await expect.poll(() => workspace.classList.contains(styles.swipingOpen)).toBe(false);
    await expect.poll(() => workspace.classList.contains(styles.swipingClose)).toBe(false);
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

it("blocks left-edge open swipe while modal/popup overlays are open or starting on the compact editor dock, without blocking generic toolbars or non-interactive overlays", async () => {
  const prevW = window.innerWidth;
  const prevH = window.innerHeight;
  await page.viewport(390, 844);
  try {
    mountWorkspace();
    const main = container.querySelector<HTMLElement>("main");
    if (!main) throw new Error("Missing main element");
    const sidebar = page.getByTestId("sidebar");

    for (const role of ["menu", "listbox", "alertdialog"] as const) {
      const overlay = document.createElement("div");
      overlay.setAttribute("role", role);
      overlay.style.cssText =
        role === "listbox"
          ? "position: fixed; width: 100px; height: 40px;"
          : "width: 100px; height: 40px;";
      document.body.appendChild(overlay);
      try {
        dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300 });
        dispatchTouchPointer(window, "pointermove", { clientX: 180, clientY: 300 });
        dispatchTouchPointer(window, "pointerup", { clientX: 180, clientY: 300 });
        await expect.element(sidebar).not.toBeVisible();
      } finally {
        overlay.remove();
      }
    }

    // Hidden / aria-hidden / inert / display:none / pointer-events:none / opacity:0 overlays and inline listboxes must NOT block edge swipe
    for (const setup of [
      (el: HTMLDivElement) => {
        el.hidden = true;
      },
      (el: HTMLDivElement) => {
        el.setAttribute("aria-hidden", "true");
      },
      (el: HTMLDivElement) => {
        el.setAttribute("inert", "");
      },
      (el: HTMLDivElement) => {
        el.style.display = "none";
      },
      (el: HTMLDivElement) => {
        el.style.visibility = "collapse";
      },
      (el: HTMLDivElement) => {
        el.style.pointerEvents = "none";
      },
      (el: HTMLDivElement) => {
        el.style.opacity = "0";
      },
      (el: HTMLDivElement) => {
        el.setAttribute("role", "listbox");
      },
    ]) {
      const inactive = document.createElement("div");
      inactive.setAttribute("role", "dialog");
      inactive.style.cssText = "width: 100px; height: 40px;";
      setup(inactive);
      document.body.appendChild(inactive);
      try {
        dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300 });
        dispatchTouchPointer(window, "pointermove", { clientX: 180, clientY: 300 });
        dispatchTouchPointer(window, "pointerup", { clientX: 180, clientY: 300 });
        await expect.element(sidebar).toBeVisible();
        // Close back with a swipe on the sidebar dialog itself (must NOT block close)
        const sidebarEl = sidebar.element();
        dispatchTouchPointer(sidebarEl, "pointerdown", { clientX: 240, clientY: 300 });
        dispatchTouchPointer(window, "pointermove", { clientX: 60, clientY: 300 });
        dispatchTouchPointer(window, "pointerup", { clientX: 60, clientY: 300 });
        await expect.element(sidebar).not.toBeVisible();
      } finally {
        inactive.remove();
      }
    }

    // Visible non-sidebar overlay blocks close swipe while sidebar is open
    dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 180, clientY: 300 });
    dispatchTouchPointer(window, "pointerup", { clientX: 180, clientY: 300 });
    await expect.element(sidebar).toBeVisible();
    const blockingMenu = document.createElement("div");
    blockingMenu.setAttribute("role", "menu");
    blockingMenu.style.cssText = "width: 100px; height: 40px;";
    document.body.appendChild(blockingMenu);
    try {
      const sidebarEl = sidebar.element();
      dispatchTouchPointer(sidebarEl, "pointerdown", { clientX: 240, clientY: 300 });
      dispatchTouchPointer(window, "pointermove", { clientX: 60, clientY: 300 });
      dispatchTouchPointer(window, "pointerup", { clientX: 60, clientY: 300 });
      await expect.element(sidebar).toBeVisible();
    } finally {
      blockingMenu.remove();
    }
    const sidebarEl = sidebar.element();
    dispatchTouchPointer(sidebarEl, "pointerdown", { clientX: 240, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 60, clientY: 300 });
    dispatchTouchPointer(window, "pointerup", { clientX: 60, clientY: 300 });
    await expect.element(sidebar).not.toBeVisible();

    // Editor compact dock blocks open swipe, while a non-scrollable generic toolbar does not
    const editorDock = document.createElement("div");
    editorDock.setAttribute("data-testid", "compact-editor-dock");
    editorDock.style.cssText = "width: 120px; height: 44px;";
    main.appendChild(editorDock);
    try {
      dispatchTouchPointer(editorDock, "pointerdown", { clientX: 16, clientY: 300 });
      dispatchTouchPointer(window, "pointermove", { clientX: 180, clientY: 300 });
      dispatchTouchPointer(window, "pointerup", { clientX: 180, clientY: 300 });
      await expect.element(sidebar).not.toBeVisible();
    } finally {
      editorDock.remove();
    }

    const toolbar = document.createElement("div");
    toolbar.setAttribute("role", "toolbar");
    toolbar.style.cssText = "width: 120px; height: 44px;";
    main.appendChild(toolbar);
    try {
      dispatchTouchPointer(toolbar, "pointerdown", { clientX: 16, clientY: 300 });
      dispatchTouchPointer(window, "pointermove", { clientX: 180, clientY: 300 });
      dispatchTouchPointer(window, "pointerup", { clientX: 180, clientY: 300 });
      await expect.element(sidebar).toBeVisible();
    } finally {
      toolbar.remove();
    }
  } finally {
    await page.viewport(prevW, prevH);
  }
});

it("skips overlay DOM queries on non-edge pointerdown and honors native :popover-open state", async () => {
  const prevW = window.innerWidth;
  const prevH = window.innerHeight;
  await page.viewport(390, 844);
  try {
    mountWorkspace();
    const main = container.querySelector<HTMLElement>("main");
    if (!main) throw new Error("Missing main element");
    const sidebar = page.getByTestId("sidebar");

    const querySpy = vi.spyOn(document, "querySelectorAll");
    try {
      dispatchTouchPointer(main, "pointerdown", { clientX: 160, clientY: 300 });
      dispatchTouchPointer(window, "pointermove", { clientX: 280, clientY: 300 });
      dispatchTouchPointer(window, "pointerup", { clientX: 280, clientY: 300 });
      expect(querySpy).not.toHaveBeenCalled();
    } finally {
      querySpy.mockRestore();
    }

    const nativePopover = document.createElement("div");
    nativePopover.setAttribute("popover", "manual");
    nativePopover.style.cssText = "width: 100px; height: 40px;";
    document.body.appendChild(nativePopover);
    try {
      nativePopover.showPopover();
      dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300 });
      dispatchTouchPointer(window, "pointermove", { clientX: 180, clientY: 300 });
      dispatchTouchPointer(window, "pointerup", { clientX: 180, clientY: 300 });
      await expect.element(sidebar).not.toBeVisible();

      nativePopover.hidePopover();
      dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300 });
      dispatchTouchPointer(window, "pointermove", { clientX: 180, clientY: 300 });
      dispatchTouchPointer(window, "pointerup", { clientX: 180, clientY: 300 });
      await expect.element(sidebar).toBeVisible();
    } finally {
      if (nativePopover.matches(":popover-open")) nativePopover.hidePopover();
      nativePopover.remove();
    }
  } finally {
    await page.viewport(prevW, prevH);
  }
});

it("avoids :popover-open selector errors when unsupported and stops listbox popup checks at sidebar boundary", async () => {
  const prevW = window.innerWidth;
  const prevH = window.innerHeight;
  await page.viewport(390, 844);
  const supportsSpy = vi.spyOn(CSS, "supports").mockReturnValue(false);
  const querySpy = vi
    .spyOn(document, "querySelectorAll")
    .mockImplementation((selectors: string) => {
      if (selectors.includes(":popover-open")) {
        throw new DOMException("unsupported selector", "SyntaxError");
      }
      return document.body.querySelectorAll(selectors);
    });
  const origMatchesValue: unknown = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "matches",
  )?.value;
  const matchesSpy = vi.spyOn(Element.prototype, "matches").mockImplementation(function (
    this: Element,
    selectors: string,
  ) {
    if (selectors.includes(":popover-open")) {
      throw new DOMException("unsupported selector", "SyntaxError");
    }
    return typeof origMatchesValue === "function"
      ? Boolean(Reflect.apply(origMatchesValue, this, [selectors]))
      : false;
  });
  try {
    mountWorkspace();
    const main = container.querySelector<HTMLElement>("main");
    if (!main) throw new Error("Missing main element");
    const sidebar = page.getByTestId("sidebar");

    // Left-edge swipe still opens the sidebar without throwing when :popover-open is unsupported.
    dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 180, clientY: 300 });
    dispatchTouchPointer(window, "pointerup", { clientX: 180, clientY: 300 });
    await expect.element(sidebar).toBeVisible();

    const sidebarEl = sidebar.element();
    // Inline listbox inside the fixed sidebar must not be misclassified as a popup overlay.
    const inlineList = document.createElement("div");
    inlineList.setAttribute("role", "listbox");
    inlineList.style.cssText = "width: 100px; height: 40px;";
    sidebarEl.appendChild(inlineList);
    try {
      dispatchTouchPointer(sidebarEl, "pointerdown", { clientX: 240, clientY: 300 });
      dispatchTouchPointer(window, "pointermove", { clientX: 60, clientY: 300 });
      dispatchTouchPointer(window, "pointerup", { clientX: 60, clientY: 300 });
      await expect.element(sidebar).not.toBeVisible();
    } finally {
      inlineList.remove();
    }

    // Re-open, then verify an absolute-positioned popup listbox inside sidebar still blocks close.
    dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 180, clientY: 300 });
    dispatchTouchPointer(window, "pointerup", { clientX: 180, clientY: 300 });
    await expect.element(sidebar).toBeVisible();

    const popupList = document.createElement("div");
    popupList.setAttribute("role", "listbox");
    popupList.style.cssText = "position: absolute; width: 100px; height: 40px;";
    sidebar.element().appendChild(popupList);
    try {
      dispatchTouchPointer(sidebar.element(), "pointerdown", { clientX: 240, clientY: 300 });
      dispatchTouchPointer(window, "pointermove", { clientX: 60, clientY: 300 });
      dispatchTouchPointer(window, "pointerup", { clientX: 60, clientY: 300 });
      await expect.element(sidebar).toBeVisible();
    } finally {
      popupList.remove();
    }
  } finally {
    matchesSpy.mockRestore();
    querySpy.mockRestore();
    supportsSpy.mockRestore();
    await page.viewport(prevW, prevH);
  }
});

it("allows sidebar swipe while non-blocking popover notifications are open and still blocks plain popovers", async () => {
  const prevW = window.innerWidth;
  const prevH = window.innerHeight;
  await page.viewport(390, 844);
  const alertToast = document.createElement("div");
  alertToast.setAttribute("popover", "manual");
  alertToast.setAttribute("role", "alert");
  alertToast.textContent = "同期エラー";
  alertToast.style.cssText =
    "position: fixed; bottom: 16px; left: 16px; width: 200px; height: 48px;";
  const statusToast = document.createElement("div");
  statusToast.setAttribute("popover", "manual");
  statusToast.setAttribute("role", "status");
  statusToast.textContent = "保存中";
  statusToast.style.cssText =
    "position: fixed; bottom: 72px; left: 16px; width: 200px; height: 40px;";
  const interactivePopover = document.createElement("div");
  interactivePopover.setAttribute("popover", "manual");
  interactivePopover.textContent = "ポップオーバー";
  interactivePopover.style.cssText =
    "position: fixed; top: 80px; left: 80px; width: 160px; height: 80px;";
  document.body.append(alertToast, statusToast, interactivePopover);
  try {
    mountWorkspace();
    const main = container.querySelector<HTMLElement>("main");
    if (!main) throw new Error("Missing main element");
    const sidebar = page.getByTestId("sidebar");

    alertToast.showPopover();
    expect(alertToast.matches(":popover-open")).toBe(true);
    dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 180, clientY: 300 });
    dispatchTouchPointer(window, "pointerup", { clientX: 180, clientY: 300 });
    await expect.element(sidebar).toBeVisible();

    dispatchTouchPointer(sidebar.element(), "pointerdown", { clientX: 240, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 60, clientY: 300 });
    dispatchTouchPointer(window, "pointerup", { clientX: 60, clientY: 300 });
    await expect.element(sidebar).not.toBeVisible();

    alertToast.hidePopover();
    statusToast.showPopover();
    dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 180, clientY: 300 });
    dispatchTouchPointer(window, "pointerup", { clientX: 180, clientY: 300 });
    await expect.element(sidebar).toBeVisible();

    dispatchTouchPointer(sidebar.element(), "pointerdown", { clientX: 240, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 60, clientY: 300 });
    dispatchTouchPointer(window, "pointerup", { clientX: 60, clientY: 300 });
    await expect.element(sidebar).not.toBeVisible();

    statusToast.hidePopover();
    interactivePopover.showPopover();
    dispatchTouchPointer(main, "pointerdown", { clientX: 20, clientY: 300 });
    dispatchTouchPointer(window, "pointermove", { clientX: 180, clientY: 300 });
    dispatchTouchPointer(window, "pointerup", { clientX: 180, clientY: 300 });
    await expect.element(sidebar).not.toBeVisible();
  } finally {
    for (const el of [alertToast, statusToast, interactivePopover]) {
      if (el.matches(":popover-open")) el.hidePopover();
      el.remove();
    }
    await page.viewport(prevW, prevH);
  }
});
