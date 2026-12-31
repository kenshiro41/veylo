import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, onTestFinished } from "vite-plus/test";
import {
  readVisualViewportMetrics,
  startVisualViewportCssSync,
  useVirtualKeyboardOpen,
  useVisualViewportCssVars,
  VISUAL_VIEWPORT_CSS_PROPERTIES,
} from "@/ui/hooks/use-visual-viewport";

function stubVisualViewport() {
  const original = Object.getOwnPropertyDescriptor(window, "visualViewport");
  const originalInnerHeight = Object.getOwnPropertyDescriptor(window, "innerHeight");
  const originalInnerWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
  const target = new EventTarget();
  let state = {
    offsetTop: 0,
    offsetLeft: 0,
    width: 390,
    height: 844,
    scale: 1,
    innerWidth: 390,
    innerHeight: 844,
  };
  Object.defineProperties(target, {
    offsetTop: { get: () => state.offsetTop },
    offsetLeft: { get: () => state.offsetLeft },
    width: { get: () => state.width },
    height: { get: () => state.height },
    scale: { get: () => state.scale },
  });
  Object.defineProperty(window, "visualViewport", { configurable: true, value: target });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    get: () => state.innerHeight,
  });
  Object.defineProperty(window, "innerWidth", { configurable: true, get: () => state.innerWidth });
  onTestFinished(() => {
    if (original) Object.defineProperty(window, "visualViewport", original);
    else Reflect.deleteProperty(window, "visualViewport");
    if (originalInnerHeight) Object.defineProperty(window, "innerHeight", originalInnerHeight);
    if (originalInnerWidth) Object.defineProperty(window, "innerWidth", originalInnerWidth);
  });
  return {
    update(next: Partial<typeof state>, eventType: "resize" | "scroll") {
      state = { ...state, ...next };
      target.dispatchEvent(new Event(eventType));
    },
  };
}

function Probe({ enabled }: { enabled: boolean }) {
  useVisualViewportCssVars();
  const open = useVirtualKeyboardOpen(enabled);
  return createElement("output", { "data-testid": "kb-open" }, String(open));
}

function mountHookProbe() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  onTestFinished(() => {
    root.unmount();
    container.remove();
  });
  return {
    container,
    render(enabled: boolean) {
      flushSync(() => {
        root.render(createElement(Probe, { enabled }));
      });
    },
  };
}

afterEach(() => {
  for (const prop of VISUAL_VIEWPORT_CSS_PROPERTIES) {
    document.documentElement.style.removeProperty(prop);
  }
});

it("publishes --vv-* variables on visualViewport resize/scroll and removes them when last subscriber stops", async () => {
  const vv = stubVisualViewport();
  const stopFirst = startVisualViewportCssSync();
  onTestFinished(stopFirst);
  const rootStyle = document.documentElement.style;

  expect(rootStyle.getPropertyValue("--vv-top")).toBe("0px");
  expect(rootStyle.getPropertyValue("--vv-height")).toBe("844px");
  expect(rootStyle.getPropertyValue("--vv-center-y")).toBe("422px");

  // Simulate iOS keyboard shrink + pan scroll.
  vv.update({ height: 420, offsetTop: 110, offsetLeft: 20, width: 350, scale: 1.1 }, "resize");
  expect(rootStyle.getPropertyValue("--vv-top")).toBe("110px");
  expect(rootStyle.getPropertyValue("--vv-left")).toBe("20px");
  expect(rootStyle.getPropertyValue("--vv-width")).toBe("350px");
  expect(rootStyle.getPropertyValue("--vv-height")).toBe("420px");
  expect(rootStyle.getPropertyValue("--vv-scale")).toBe("1.1");
  expect(rootStyle.getPropertyValue("--vv-center-x")).toBe("195px");
  expect(rootStyle.getPropertyValue("--vv-center-y")).toBe("320px");

  // Coalesced scroll events in the same animation frame apply the latest offset once.
  vv.update({ offsetTop: 150 }, "scroll");
  vv.update({ offsetTop: 180 }, "scroll");
  await expect.poll(() => rootStyle.getPropertyValue("--vv-top")).toBe("180px");
  expect(rootStyle.getPropertyValue("--vv-center-y")).toBe("390px");

  // Reference-counted teardown keeps variables while a second subscriber remains active.
  const stopSecond = startVisualViewportCssSync();
  stopFirst();
  expect(rootStyle.getPropertyValue("--vv-height")).toBe("420px");
  stopSecond();
  expect(rootStyle.getPropertyValue("--vv-height")).toBe("");
  expect(rootStyle.getPropertyValue("--vv-center-y")).toBe("");
});

it("tracks virtual keyboard open/close in React hooks while ignoring pinch-zoom and disabled state", () => {
  const vv = stubVisualViewport();
  const probe = mountHookProbe();
  probe.render(false);
  expect(probe.container.textContent).toBe("false");
  expect(readVisualViewportMetrics().height).toBe(844);

  probe.render(true);
  expect(probe.container.textContent).toBe("false");

  flushSync(() => {
    vv.update({ height: 480, scale: 1 }, "resize");
  });
  expect(probe.container.textContent).toBe("true");
  expect(document.documentElement.style.getPropertyValue("--vv-height")).toBe("480px");

  // 2x pinch zoom shrinks visualViewport.height to 422 while height * scale remains 844 -> closed.
  flushSync(() => {
    vv.update({ height: 422, scale: 2 }, "resize");
  });
  expect(probe.container.textContent).toBe("false");

  // Disabling resets open state cleanly.
  flushSync(() => {
    vv.update({ height: 460, scale: 1 }, "resize");
  });
  expect(probe.container.textContent).toBe("true");
  probe.render(false);
  expect(probe.container.textContent).toBe("false");
});
