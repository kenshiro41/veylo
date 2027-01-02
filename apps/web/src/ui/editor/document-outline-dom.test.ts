import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  keepOutlineItemVisible,
  measureActiveOutlineHeading,
  prefersReducedMotion,
  restoreOutlineFocus,
  scrollToHeadingElement,
  type EditorOutlineTarget,
} from "./document-outline-dom.client";

function makeTarget(map: Map<string, HTMLElement>): EditorOutlineTarget {
  return {
    getHeadings: () => [],
    subscribe: () => () => {},
    getHeadingElement: (id) => map.get(id) ?? null,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("scrolls to heading accounting for sticky topbar height and reduced motion preference", () => {
  const topbar = document.body.appendChild(document.createElement("div"));
  topbar.dataset.testid = "topbar";
  topbar.style.position = "sticky";
  vi.spyOn(topbar, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 48));

  const heading = document.body.appendChild(document.createElement("h2"));
  vi.spyOn(heading, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 300, 500, 30));

  const scrollSpy = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  const mql = window.matchMedia("(prefers-reduced-motion: reduce)");
  const matchesSpy = vi.spyOn(mql, "matches", "get").mockReturnValue(true);
  vi.spyOn(window, "matchMedia").mockReturnValue(mql);

  try {
    expect(prefersReducedMotion()).toBe(true);
    scrollToHeadingElement(heading);
    expect(scrollSpy).toHaveBeenCalledWith({
      top: 300 + window.scrollY - 48 - 16,
      behavior: "instant",
    });

    matchesSpy.mockReturnValue(false);
    expect(prefersReducedMotion()).toBe(false);
    scrollToHeadingElement(heading);
    expect(scrollSpy).toHaveBeenLastCalledWith({
      top: 300 + window.scrollY - 48 - 16,
      behavior: "smooth",
    });
  } finally {
    topbar.remove();
    heading.remove();
  }
});

it("measures active outline heading and returns null when target or headings are empty", () => {
  expect(measureActiveOutlineHeading([], null)).toBeNull();

  const h1 = document.body.appendChild(document.createElement("h1"));
  const h2 = document.body.appendChild(document.createElement("h2"));
  vi.spyOn(h1, "getBoundingClientRect").mockReturnValue(new DOMRect(0, -100, 400, 30));
  vi.spyOn(h2, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 10, 400, 30));

  const target = makeTarget(
    new Map<string, HTMLElement>([
      ["h1", h1],
      ["h2", h2],
    ]),
  );
  try {
    const active = measureActiveOutlineHeading(
      [
        { id: "h1", level: 1, text: "One", depth: 0, duplicateIndex: 0 },
        { id: "missing", level: 2, text: "Missing", depth: 1, duplicateIndex: 0 },
        { id: "h2", level: 2, text: "Two", depth: 1, duplicateIndex: 0 },
      ],
      target,
    );
    expect(active).toBe("h2");
  } finally {
    h1.remove();
    h2.remove();
  }
});

it("scrolls outline container to keep items visible above and below viewport", () => {
  const container = document.createElement("div");
  const item = document.createElement("button");
  let scrollTop = 50;
  Object.defineProperty(container, "scrollHeight", { configurable: true, value: 400 });
  Object.defineProperty(container, "clientHeight", { configurable: true, value: 100 });
  Object.defineProperty(container, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (v: number) => {
      scrollTop = v;
    },
  });
  vi.spyOn(container, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 200, 100));

  // Item above top edge
  vi.spyOn(item, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 90, 200, 20));
  keepOutlineItemVisible(container, item);
  expect(container.scrollTop).toBe(32);

  // Item below bottom edge
  vi.spyOn(item, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 195, 200, 20));
  keepOutlineItemVisible(container, item);
  expect(container.scrollTop).toBe(55);

  // Non-scrollable container is a no-op
  Object.defineProperty(container, "scrollHeight", { configurable: true, value: 100 });
  keepOutlineItemVisible(container, item);
  expect(container.scrollTop).toBe(55);
});

it("restores outline focus only for connected, enabled, visible elements", () => {
  restoreOutlineFocus(null);

  const detached = document.createElement("button");
  const detachedFocus = vi.spyOn(detached, "focus");
  restoreOutlineFocus(detached);
  expect(detachedFocus).not.toHaveBeenCalled();

  const btn = document.body.appendChild(document.createElement("button"));
  btn.textContent = "Outline";
  try {
    const focusSpy = vi.spyOn(btn, "focus");

    btn.disabled = true;
    restoreOutlineFocus(btn);
    expect(focusSpy).not.toHaveBeenCalled();

    btn.disabled = false;
    btn.style.visibility = "hidden";
    restoreOutlineFocus(btn);
    expect(focusSpy).not.toHaveBeenCalled();

    btn.style.visibility = "visible";
    restoreOutlineFocus(btn);
    expect(focusSpy).toHaveBeenCalledTimes(1);
  } finally {
    btn.remove();
  }
});
