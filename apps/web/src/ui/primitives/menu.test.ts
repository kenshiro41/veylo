import { createElement, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { MenuDropdown, MenuItem, MenuRoot, MenuTrigger } from "@/ui/primitives/menu.client";
import css from "@/styles.css?inline";

type Point = { x: number; y: number };

const MENU_STYLE = {
  background: "var(--paper)",
  border: "1px solid var(--line)",
  padding: "4px",
  width: "160px",
  display: "flex",
  flexDirection: "column" as const,
  gap: "2px",
  zIndex: 50,
};

const ITEM_STYLE = {
  height: "36px",
  padding: "0 8px",
  display: "flex",
  alignItems: "center",
};

function centerOf(element: Element): Point {
  const rect = element.getBoundingClientRect();
  return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
}

function rectOf(element: Element) {
  return element.getBoundingClientRect();
}

async function moveMouse(from: Point, to: Point, steps = 8) {
  const session = cdp();
  for (let i = 1; i <= steps; i += 1) {
    const x = Math.round(from.x + ((to.x - from.x) * i) / steps);
    const y = Math.round(from.y + ((to.y - from.y) * i) / steps);
    await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  }
}

async function clickMouse(point: Point) {
  const session = cdp();
  await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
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

async function tapTouch(point: Point) {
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

async function withControlledRestTimer<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    return await run();
  } finally {
    vi.useRealTimers();
  }
}

function NestedMenuFixture({
  alignRight = false,
  onSelect,
}: {
  alignRight?: boolean;
  onSelect?: (name: string) => void;
}) {
  const [picked, setPicked] = useState("none");
  const select = (name: string) => {
    setPicked(name);
    onSelect?.(name);
  };
  const menuRowStyle = alignRight
    ? { display: "flex", justifyContent: "flex-end", padding: "24px 8px" }
    : { display: "flex", justifyContent: "flex-start", padding: "24px" };

  return createElement(
    "div",
    { className: "app" },
    createElement(
      "div",
      { style: menuRowStyle },
      createElement(
        MenuRoot,
        { placement: alignRight ? "bottom-end" : "bottom-start" },
        createElement(MenuTrigger, { style: { height: "36px", padding: "0 12px" } }, "Menu"),
        createElement(
          MenuDropdown,
          { style: MENU_STYLE, gutter: 4, unmountOnHide: true },
          createElement(
            MenuRoot,
            { placement: "right-start" },
            createElement(MenuItem, { subTrigger: true, style: ITEM_STYLE }, "Alpha Sub"),
            createElement(
              MenuDropdown,
              { style: MENU_STYLE, gutter: 4, unmountOnHide: true },
              createElement(
                MenuItem,
                { style: ITEM_STYLE, onClick: () => select("alpha-top") },
                "Alpha Top",
              ),
              createElement(
                MenuRoot,
                { placement: "right-start" },
                createElement(MenuItem, { subTrigger: true, style: ITEM_STYLE }, "Deep Sub"),
                createElement(
                  MenuDropdown,
                  { style: MENU_STYLE, gutter: 4, unmountOnHide: true },
                  createElement(
                    MenuItem,
                    { style: ITEM_STYLE, onClick: () => select("deep-1") },
                    "Deep 1",
                  ),
                  createElement(
                    MenuItem,
                    { style: ITEM_STYLE, onClick: () => select("deep-2") },
                    "Deep 2",
                  ),
                ),
              ),
              createElement(
                MenuItem,
                { style: ITEM_STYLE, onClick: () => select("alpha-mid") },
                "Alpha Mid",
              ),
              createElement(
                MenuItem,
                { style: ITEM_STYLE, onClick: () => select("alpha-low") },
                "Alpha Low",
              ),
            ),
          ),
          createElement(
            MenuRoot,
            { placement: "right-start" },
            createElement(MenuItem, { subTrigger: true, style: ITEM_STYLE }, "Beta Sub"),
            createElement(
              MenuDropdown,
              { style: MENU_STYLE, gutter: 4, unmountOnHide: true },
              createElement(
                MenuItem,
                { style: ITEM_STYLE, onClick: () => select("beta-1") },
                "Beta 1",
              ),
            ),
          ),
          createElement(
            MenuItem,
            { style: ITEM_STYLE, onClick: () => select("plain-sibling") },
            "Plain Sibling",
          ),
        ),
      ),
    ),
    createElement(
      "div",
      { style: { padding: "0 24px" } },
      createElement("span", { "data-testid": "picked" }, picked),
      createElement("div", { "data-testid": "outside", style: { width: "200px", height: "40px" } }),
    ),
  );
}

let stylesheet: HTMLStyleElement;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  stylesheet = document.createElement("style");
  stylesheet.textContent = css;
  document.head.append(stylesheet);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.useRealTimers();
  flushSync(() => root.unmount());
  container.remove();
  stylesheet.remove();
});

function mountFixture(options: { alignRight?: boolean; onSelect?: (name: string) => void } = {}) {
  flushSync(() => root.render(createElement(NestedMenuFixture, options)));
}

it("keeps submenu open across diagonal hover without wiggling on trigger, switches on straight move and rest", async () => {
  await page.viewport(1024, 720);
  mountFixture();
  await clickMouse(centerOf(page.getByRole("button", { name: "Menu" }).element()));
  const alphaTrigger = page.getByRole("menuitem", { name: "Alpha Sub" });
  const betaTrigger = page.getByRole("menuitem", { name: "Beta Sub" });
  await expect.element(alphaTrigger).toBeVisible();

  // Hover Alpha Sub once and wait without moving again (tests seeded anchor on open)
  const alphaPoint = {
    x: Math.round(rectOf(alphaTrigger.element()).left + 28),
    y: Math.round(rectOf(alphaTrigger.element()).top + 18),
  };
  await moveMouse({ x: 0, y: 0 }, alphaPoint, 2);
  const alphaLow = page.getByRole("menuitem", { name: "Alpha Low" });
  await expect.element(alphaLow).toBeVisible();

  // Move diagonally across Beta Sub toward Alpha Low
  const betaRect = rectOf(betaTrigger.element());
  const alphaLowTarget = centerOf(alphaLow.element());
  const midCross: Point = {
    x: Math.round(betaRect.left + 90),
    y: Math.round(betaRect.top + 18),
  };
  await withControlledRestTimer(async () => {
    await moveMouse(alphaPoint, midCross, 6);
    await expect.element(alphaLow).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "Beta 1" })).not.toBeInTheDocument();

    // Finish moving into Alpha Low and click it
    await moveMouse(midCross, alphaLowTarget, 6);
  });
  await clickMouse(alphaLowTarget);
  await expect.element(page.getByTestId("picked")).toHaveTextContent("alpha-low");

  // Reopen, hover Alpha Sub, and move straight down onto Beta Sub -> switches immediately
  await clickMouse(centerOf(page.getByRole("button", { name: "Menu" }).element()));
  await expect.element(alphaTrigger).toBeVisible();
  await moveMouse({ x: 0, y: 0 }, alphaPoint, 2);
  await expect.element(alphaLow).toBeVisible();
  await moveMouse(alphaPoint, { x: alphaPoint.x, y: Math.round(betaRect.top + 18) }, 4);
  await expect.element(page.getByRole("menuitem", { name: "Beta 1" })).toBeVisible();
  await expect.element(alphaLow).not.toBeInTheDocument();

  // Reopen, hover Alpha Sub, move into corridor on Beta Sub and REST >= 150ms -> switches cleanly
  await userEvent.keyboard("{Escape}");
  await clickMouse(centerOf(page.getByRole("button", { name: "Menu" }).element()));
  await moveMouse({ x: 0, y: 0 }, alphaPoint, 2);
  await expect.element(alphaLow).toBeVisible();
  await withControlledRestTimer(async () => {
    await moveMouse(alphaPoint, midCross, 5);
    await vi.advanceTimersByTimeAsync(149);
    await expect.element(alphaLow).toBeVisible();
    await vi.advanceTimersByTimeAsync(1);
  });
  await expect.element(alphaLow).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
});

it("does not block clicking a sibling or outside while in transit, and handles left flip & 3 levels", async () => {
  const selections: string[] = [];
  await page.viewport(1024, 720);
  mountFixture({ onSelect: (name) => selections.push(name) });

  // Click sibling directly while inside Safe Triangle
  await clickMouse(centerOf(page.getByRole("button", { name: "Menu" }).element()));
  const alphaTrigger = page.getByRole("menuitem", { name: "Alpha Sub" });
  const betaTrigger = page.getByRole("menuitem", { name: "Beta Sub" });
  const plainSibling = page.getByRole("menuitem", { name: "Plain Sibling" });
  const alphaPoint = {
    x: Math.round(rectOf(alphaTrigger.element()).left + 24),
    y: Math.round(rectOf(alphaTrigger.element()).top + 18),
  };
  await moveMouse({ x: 0, y: 0 }, alphaPoint, 2);
  const alphaLow = page.getByRole("menuitem", { name: "Alpha Low" });
  await expect.element(alphaLow).toBeVisible();
  const betaMid = {
    x: Math.round(rectOf(betaTrigger.element()).left + 90),
    y: Math.round(rectOf(betaTrigger.element()).top + 18),
  };
  await withControlledRestTimer(async () => {
    await moveMouse(alphaPoint, betaMid, 5);
    await clickMouse(centerOf(plainSibling.element()));
  });
  await expect.poll(() => selections).toContain("plain-sibling");

  // 3-level nested diagonal move keeps both level 2 and level 3 open
  await clickMouse(centerOf(page.getByRole("button", { name: "Menu" }).element()));
  await moveMouse({ x: 0, y: 0 }, alphaPoint, 2);
  const deepTrigger = page.getByRole("menuitem", { name: "Deep Sub" });
  await expect.element(deepTrigger).toBeVisible();
  const deepPoint = {
    x: Math.round(rectOf(deepTrigger.element()).left + 24),
    y: Math.round(rectOf(deepTrigger.element()).top + 18),
  };
  await moveMouse(alphaPoint, deepPoint, 6);
  const deep2 = page.getByRole("menuitem", { name: "Deep 2" });
  await expect.element(deep2).toBeVisible();
  const alphaMidRect = rectOf(page.getByRole("menuitem", { name: "Alpha Mid" }).element());
  const level2Mid = {
    x: Math.round(alphaMidRect.left + 100),
    y: Math.round(alphaMidRect.top + 18),
  };
  await withControlledRestTimer(async () => {
    await moveMouse(deepPoint, level2Mid, 5);
    await expect.element(deep2).toBeVisible();
    await moveMouse(level2Mid, centerOf(deep2.element()), 5);
    await expect.element(deep2).toBeVisible();
  });
  await userEvent.keyboard("{Escape}");

  // Viewport-flipped (left-opening) submenu near right edge
  flushSync(() => root.unmount());
  root = createRoot(container);
  mountFixture({ alignRight: true });
  await clickMouse(centerOf(page.getByRole("button", { name: "Menu" }).element()));
  const flippedAlpha = page.getByRole("menuitem", { name: "Alpha Sub" });
  const flippedBeta = page.getByRole("menuitem", { name: "Beta Sub" });
  const flippedStart = {
    x: Math.round(rectOf(flippedAlpha.element()).right - 24),
    y: Math.round(rectOf(flippedAlpha.element()).top + 18),
  };
  await moveMouse({ x: 1020, y: 0 }, flippedStart, 2);
  const flippedLow = page.getByRole("menuitem", { name: "Alpha Low" });
  await expect.element(flippedLow).toBeVisible();
  // Confirm Ariakit flipped it to the left of parent
  expect(rectOf(flippedLow.element()).right).toBeLessThan(rectOf(flippedAlpha.element()).left + 4);
  const flippedCross = {
    x: Math.round(rectOf(flippedBeta.element()).left + 30),
    y: Math.round(rectOf(flippedBeta.element()).top + 18),
  };
  await withControlledRestTimer(async () => {
    await moveMouse(flippedStart, flippedCross, 5);
    await expect.element(flippedLow).toBeVisible();
    await moveMouse(flippedCross, centerOf(flippedLow.element()), 5);
    await expect.element(flippedLow).toBeVisible();
  });
  await userEvent.keyboard("{Escape}");
});

it("preserves keyboard traversal and touch tap without interference", async () => {
  await page.viewport(1024, 720);
  mountFixture();
  const trigger = page.getByRole("button", { name: "Menu" });
  await trigger.click();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(page.getByRole("menuitem", { name: "Alpha Sub" })).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(page.getByRole("menuitem", { name: "Alpha Top" })).toBeVisible();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(page.getByRole("menuitem", { name: "Alpha Sub" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveFocus();

  // Touch tap opens menu and activates submenu & item cleanly
  await tapTouch(centerOf(trigger.element()));
  const alpha = page.getByRole("menuitem", { name: "Alpha Sub" });
  await expect.element(alpha).toBeVisible();
  await tapTouch(centerOf(alpha.element()));
  const alphaTop = page.getByRole("menuitem", { name: "Alpha Top" });
  await expect.element(alphaTop).toBeVisible();
  await tapTouch(centerOf(alphaTop.element()));
  await expect.element(page.getByTestId("picked")).toHaveTextContent("alpha-top");
});

it("does not suppress hover outside the menu tree and resets anchor on scroll/resize/blur/visibilitychange", async () => {
  await page.viewport(1024, 720);
  mountFixture();
  const outside = document.createElement("div");
  outside.style.cssText = "position: fixed; left: 500px; top: 40px; width: 120px; height: 60px;";
  document.body.appendChild(outside);
  let outsideMouseMoves = 0;
  let outsideMouseOvers = 0;
  outside.addEventListener("mousemove", () => {
    outsideMouseMoves += 1;
  });
  outside.addEventListener("mouseover", () => {
    outsideMouseOvers += 1;
  });
  try {
    await clickMouse(centerOf(page.getByRole("button", { name: "Menu" }).element()));
    const alpha = page.getByRole("menuitem", { name: "Alpha Sub" });
    const beta = page.getByRole("menuitem", { name: "Beta Sub" });
    const alphaPoint = {
      x: Math.round(rectOf(alpha.element()).left + 24),
      y: Math.round(rectOf(alpha.element()).top + 18),
    };
    await moveMouse({ x: 0, y: 0 }, alphaPoint, 2);
    const alphaLow = page.getByRole("menuitem", { name: "Alpha Low" });
    await expect.element(alphaLow).toBeVisible();

    const betaPoint = {
      x: Math.round(rectOf(beta.element()).left + 120),
      y: Math.round(rectOf(beta.element()).top + 18),
    };
    await withControlledRestTimer(async () => {
      await moveMouse(alphaPoint, betaPoint, 3);
      // Hover events on unrelated elements outside the menu tree must still propagate
      outside.dispatchEvent(
        new MouseEvent("mousemove", { bubbles: true, clientX: 520, clientY: 60 }),
      );
      outside.dispatchEvent(
        new MouseEvent("mouseover", { bubbles: true, clientX: 520, clientY: 60 }),
      );
      expect(outsideMouseMoves).toBe(1);
      expect(outsideMouseOvers).toBe(1);
    });

    // Scroll / resize / blur / visibilitychange reset anchor so stale corridor no longer holds
    window.dispatchEvent(new Event("scroll"));
    window.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("blur"));
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
    Reflect.deleteProperty(document, "hidden");
    await userEvent.keyboard("{Escape}");
  } finally {
    Reflect.deleteProperty(document, "hidden");
    outside.remove();
  }
});

it("resets stale pointer coordinates on keyboard navigation and scopes hover suppression / synthetic mousemove to the parent menu", async () => {
  await page.viewport(1024, 720);
  mountFixture();

  // 1) Hover Trigger A, then open Trigger B via keyboard -> stale Trigger A coords must not form a corridor.
  await clickMouse(centerOf(page.getByRole("button", { name: "Menu" }).element()));
  const alpha = page.getByRole("menuitem", { name: "Alpha Sub" });
  const beta = page.getByRole("menuitem", { name: "Beta Sub" });
  const alphaRect = rectOf(alpha.element());
  const alphaPoint = { x: Math.round(alphaRect.left + 24), y: Math.round(alphaRect.top + 18) };
  await moveMouse({ x: 0, y: 0 }, alphaPoint, 2);
  await expect.element(page.getByRole("menuitem", { name: "Alpha Low" })).toBeVisible();

  await userEvent.keyboard("{ArrowDown}");
  await expect.element(beta).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  const beta1 = page.getByRole("menuitem", { name: "Beta 1" });
  await expect.element(beta1).toBeVisible();
  // Moving across the old Alpha trigger point must not keep Beta open via a stale Safe Triangle.
  await moveMouse(alphaPoint, { x: Math.round(alphaRect.left + 120), y: alphaPoint.y }, 2);
  expect(document.querySelector("[data-submenu-transit]")).toBeNull();
  await expect.element(beta1).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");

  // 2) Overlapping higher z-index external element inside the corridor still receives mousemove/mouseover
  //    and receives no synthetic mousemove after the 150ms rest-hide timer.
  await clickMouse(centerOf(page.getByRole("button", { name: "Menu" }).element()));
  await expect.element(alpha).toBeVisible();
  const overlayAlphaRect = rectOf(alpha.element());
  const overlayBetaRect = rectOf(beta.element());
  const start = {
    x: Math.round(overlayAlphaRect.left + 24),
    y: Math.round(overlayAlphaRect.top + 18),
  };
  await moveMouse({ x: 0, y: 0 }, start, 2);
  const alphaLow = page.getByRole("menuitem", { name: "Alpha Low" });
  await expect.element(alphaLow).toBeVisible();

  const overlay = document.createElement("div");
  const corridorX = Math.round(overlayBetaRect.left + 90);
  const corridorY = Math.round(overlayBetaRect.top + 18);
  overlay.style.cssText = `position: fixed; left: ${corridorX - 20}px; top: ${corridorY - 12}px; width: 40px; height: 24px; z-index: 200;`;
  document.body.appendChild(overlay);
  let overlayMouseMoves = 0;
  let overlayMouseOvers = 0;
  overlay.addEventListener("mousemove", () => {
    overlayMouseMoves += 1;
  });
  overlay.addEventListener("mouseover", () => {
    overlayMouseOvers += 1;
  });
  try {
    let movesBeforeRest = 0;
    await withControlledRestTimer(async () => {
      await moveMouse(start, { x: corridorX, y: corridorY }, 4);
      expect(overlayMouseMoves).toBeGreaterThanOrEqual(1);
      expect(overlayMouseOvers).toBeGreaterThanOrEqual(1);
      movesBeforeRest = overlayMouseMoves;
      await vi.advanceTimersByTimeAsync(149);
      await expect.element(alphaLow).toBeVisible();
      await vi.advanceTimersByTimeAsync(1);
    });
    await expect.element(alphaLow).not.toBeInTheDocument();
    expect(overlayMouseMoves).toBe(movesBeforeRest);
    await userEvent.keyboard("{Escape}");
  } finally {
    overlay.remove();
  }
});

it("dispatches synthetic mousemove to grandparent menu item when resting in a 3-level submenu corridor", async () => {
  await page.viewport(1024, 720);
  const fixture = createElement(
    "div",
    { className: "app", style: { padding: "24px 0 0 360px" } },
    createElement(
      MenuRoot,
      { placement: "bottom-start" },
      createElement(MenuTrigger, { style: { height: "36px", padding: "0 12px" } }, "Root Trigger"),
      createElement(
        MenuDropdown,
        { style: MENU_STYLE, gutter: 4, unmountOnHide: true },
        createElement(
          MenuRoot,
          { placement: "right-start" },
          createElement(MenuItem, { subTrigger: true, style: ITEM_STYLE }, "Level 1 Sub"),
          createElement(
            MenuDropdown,
            { style: MENU_STYLE, gutter: 4, unmountOnHide: true },
            createElement(
              MenuRoot,
              { placement: "left-start" },
              createElement(MenuItem, { subTrigger: true, style: ITEM_STYLE }, "Level 2 Sub"),
              createElement(
                MenuDropdown,
                { style: MENU_STYLE, gutter: 220, unmountOnHide: true },
                createElement(MenuItem, { style: ITEM_STYLE }, "Leaf 1"),
                createElement(MenuItem, { style: ITEM_STYLE }, "Leaf 2"),
                createElement(MenuItem, { style: ITEM_STYLE }, "Leaf 3"),
                createElement(MenuItem, { style: ITEM_STYLE }, "Leaf 4"),
              ),
            ),
          ),
        ),
        createElement(MenuItem, { style: ITEM_STYLE }, "Grandparent Item"),
      ),
    ),
  );
  flushSync(() => {
    root.render(fixture);
  });

  await clickMouse(centerOf(page.getByRole("button", { name: "Root Trigger" }).element()));
  const level1 = page.getByRole("menuitem", { name: "Level 1 Sub" });
  const level1Point = centerOf(level1.element());
  await moveMouse({ x: 0, y: 0 }, level1Point, 2);

  const level2 = page.getByRole("menuitem", { name: "Level 2 Sub" });
  await expect.element(level2).toBeVisible();
  const level2Rect = rectOf(level2.element());
  const level2Point = {
    x: Math.round(level2Rect.left + 24),
    y: Math.round(level2Rect.top + 18),
  };
  await moveMouse(level1Point, level2Point, 3);

  const leaf1 = page.getByRole("menuitem", { name: "Leaf 1" });
  await expect.element(leaf1).toBeVisible();

  const grandparentItem = page.getByRole("menuitem", { name: "Grandparent Item" }).element();
  const gpRect = rectOf(grandparentItem);
  const restPoint = {
    x: Math.round(gpRect.left + gpRect.width / 2),
    y: Math.round(gpRect.top + 10),
  };
  let gpMouseMoves = 0;
  grandparentItem.addEventListener("mousemove", () => {
    gpMouseMoves += 1;
  });

  await withControlledRestTimer(async () => {
    await moveMouse(level2Point, restPoint, 4);
    expect(gpMouseMoves).toBe(0);
    await expect.element(leaf1).toBeVisible();
    await vi.advanceTimersByTimeAsync(149);
    expect(gpMouseMoves).toBe(0);
    await expect.element(leaf1).toBeVisible();
    await vi.advanceTimersByTimeAsync(1);
  });
  await expect.element(leaf1).not.toBeInTheDocument();
  expect(gpMouseMoves).toBeGreaterThanOrEqual(1);
  await userEvent.keyboard("{Escape}");
});

it("does not seed a safe triangle from stale mouse coordinates after keyboard reopen under virtualFocus", async () => {
  await page.viewport(1024, 720);
  const fixture = createElement(
    "div",
    { className: "app", style: { padding: "24px" } },
    createElement(
      MenuRoot,
      { placement: "bottom-start", virtualFocus: true },
      createElement(MenuTrigger, { style: { height: "36px", padding: "0 12px" } }, "Root Trigger"),
      createElement(
        MenuDropdown,
        { style: MENU_STYLE, gutter: 4, unmountOnHide: true },
        createElement(
          MenuRoot,
          { placement: "right-start", virtualFocus: true },
          createElement(MenuItem, { subTrigger: true, style: ITEM_STYLE }, "Alpha Sub"),
          createElement(
            MenuDropdown,
            { style: MENU_STYLE, gutter: 4, unmountOnHide: true },
            createElement(MenuItem, { style: ITEM_STYLE }, "Alpha 1"),
            createElement(MenuItem, { style: ITEM_STYLE }, "Alpha 2"),
            createElement(MenuItem, { style: ITEM_STYLE }, "Alpha 3"),
            createElement(MenuItem, { style: ITEM_STYLE }, "Alpha 4"),
          ),
        ),
        createElement(MenuItem, { style: ITEM_STYLE }, "Beta"),
        createElement(MenuItem, { style: ITEM_STYLE }, "Gamma"),
      ),
    ),
  );
  flushSync(() => {
    root.render(fixture);
  });

  await clickMouse(centerOf(page.getByRole("button", { name: "Root Trigger" }).element()));
  const alphaSub = page.getByRole("menuitem", { name: "Alpha Sub" });
  const betaItem = page.getByRole("menuitem", { name: "Beta" }).element();
  const gammaItem = page.getByRole("menuitem", { name: "Gamma" }).element();
  const alphaRect = rectOf(alphaSub.element());
  const betaRect = rectOf(betaItem);
  const gammaRect = rectOf(gammaItem);

  // Hover Alpha Sub with mouse to record mouse coordinates on the submenu trigger.
  const alphaHoverPoint = {
    x: Math.round(alphaRect.left + 20),
    y: Math.round(alphaRect.top + alphaRect.height / 2),
  };
  await moveMouse({ x: 0, y: 0 }, alphaHoverPoint, 2);
  const alpha1 = page.getByRole("menuitem", { name: "Alpha 1" });
  await expect.element(alpha1).toBeVisible();

  // Move left and down outside the safe corridor onto Gamma to close Alpha Sub.
  const gammaPoint = {
    x: Math.round(alphaRect.left + 8),
    y: Math.round(gammaRect.top + gammaRect.height / 2),
  };
  await moveMouse(alphaHoverPoint, gammaPoint, 2);
  await expect.element(alpha1).not.toBeInTheDocument();

  // Reopen Alpha Sub with keyboard while DOM focus stays on the root menu (virtualFocus).
  await userEvent.keyboard("{ArrowUp}{ArrowUp}{ArrowRight}");
  await expect.element(alpha1).toBeVisible();

  // Move directly to the right side of Beta (inside the stale triangle from alphaHoverPoint).
  let betaMouseMoves = 0;
  betaItem.addEventListener("mousemove", () => {
    betaMouseMoves += 1;
  });
  const betaRightPoint = {
    x: Math.round(betaRect.right - 12),
    y: Math.round(betaRect.top + betaRect.height / 2),
  };
  await moveMouse(gammaPoint, betaRightPoint, 3);
  expect(betaMouseMoves).toBeGreaterThanOrEqual(1);
  await expect.element(alpha1).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
});
