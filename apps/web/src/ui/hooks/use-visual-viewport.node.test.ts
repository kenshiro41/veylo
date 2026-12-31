import { expect, it } from "vite-plus/test";
import {
  computeVisualViewportMetrics,
  evaluateVirtualKeyboardOpen,
  readVisualViewportMetrics,
  startVisualViewportCssSync,
  type ViewportBaseline,
} from "@/ui/hooks/use-visual-viewport";

it("computes visual viewport metrics with offsetTop, offsetLeft, width, height, and centers", () => {
  const metrics = computeVisualViewportMetrics({
    layoutWidth: 390,
    innerWidth: 390,
    innerHeight: 844,
    visualViewport: {
      offsetTop: 72,
      offsetLeft: 18,
      width: 320,
      height: 360,
      scale: 1.25,
    },
  });
  expect(metrics).toStrictEqual({
    top: 72,
    left: 18,
    width: 320,
    height: 360,
    scale: 1.25,
    centerX: 178,
    centerY: 252,
  });
});

it("falls back cleanly to innerWidth and innerHeight when visualViewport is unavailable", () => {
  const metrics = computeVisualViewportMetrics({
    layoutWidth: 390,
    innerWidth: 390,
    innerHeight: 844,
    visualViewport: null,
  });
  expect(metrics).toStrictEqual({
    top: 0,
    left: 0,
    width: 390,
    height: 844,
    scale: 1,
    centerX: 195,
    centerY: 422,
  });
});

it.for([
  {
    label: "browser bar collapse/expand (< 120px) stays closed",
    initial: { width: 390, height: 844 },
    next: {
      layoutWidth: 390,
      innerWidth: 390,
      innerHeight: 760,
      visualViewport: { offsetTop: 0, offsetLeft: 0, width: 390, height: 760, scale: 1 },
    },
    expected: false,
  },
  {
    label: "iOS visualViewport-only keyboard shrink opens keyboard",
    initial: { width: 390, height: 844 },
    next: {
      layoutWidth: 390,
      innerWidth: 390,
      innerHeight: 844,
      visualViewport: { offsetTop: 120, offsetLeft: 0, width: 390, height: 480, scale: 1 },
    },
    expected: true,
  },
  {
    label: "Android resizes-content shrink opens keyboard",
    initial: { width: 390, height: 844 },
    next: {
      layoutWidth: 390,
      innerWidth: 390,
      innerHeight: 490,
      visualViewport: { offsetTop: 0, offsetLeft: 0, width: 390, height: 490, scale: 1 },
    },
    expected: true,
  },
  {
    label: "pinch-zoom shrink normalized by scale stays closed",
    initial: { width: 390, height: 844 },
    next: {
      layoutWidth: 390,
      innerWidth: 195,
      innerHeight: 422,
      visualViewport: { offsetTop: 90, offsetLeft: 40, width: 195, height: 422, scale: 2 },
    },
    expected: false,
  },
  {
    label: "orientation rotation to landscape resets baseline instead of flagging keyboard",
    initial: { width: 390, height: 844 },
    next: {
      layoutWidth: 844,
      innerWidth: 844,
      innerHeight: 390,
      visualViewport: { offsetTop: 0, offsetLeft: 0, width: 844, height: 390, scale: 1 },
    },
    expected: false,
  },
])("evaluates virtual keyboard state: $label", ({ initial, next, expected }) => {
  const baseline: ViewportBaseline = { ...initial };
  expect(evaluateVirtualKeyboardOpen(baseline, next)).toBe(expected);
});

it("preserves portrait baseline across Android minor innerWidth wobble while zoomed", () => {
  const baseline: ViewportBaseline = { width: 390, height: 844 };
  // Pinch zoom shrinks visual innerWidth without changing layoutWidth.
  expect(
    evaluateVirtualKeyboardOpen(baseline, {
      layoutWidth: 390,
      innerWidth: 260,
      innerHeight: 560,
      visualViewport: { offsetTop: 40, offsetLeft: 30, width: 260, height: 562, scale: 1.5 },
    }),
  ).toBe(false);
  expect(baseline).toStrictEqual({ width: 390, height: 844 });

  // Opening the keyboard while zoomed still detects the real height drop.
  expect(
    evaluateVirtualKeyboardOpen(baseline, {
      layoutWidth: 390,
      innerWidth: 260,
      innerHeight: 320,
      visualViewport: { offsetTop: 40, offsetLeft: 30, width: 260, height: 320, scale: 1.5 },
    }),
  ).toBe(true);
});

it("sanitizes non-finite viewport inputs and provides safe SSR defaults when window is absent", () => {
  expect(readVisualViewportMetrics()).toStrictEqual({
    top: 0,
    left: 0,
    width: 1024,
    height: 768,
    scale: 1,
    centerX: 512,
    centerY: 384,
  });
  const stop = startVisualViewportCssSync();
  expect(typeof stop).toBe("function");
  stop();

  const sanitized = computeVisualViewportMetrics({
    layoutWidth: 0,
    innerWidth: Number.NaN,
    innerHeight: -10,
    visualViewport: {
      offsetTop: Number.NaN,
      offsetLeft: Number.POSITIVE_INFINITY,
      width: 0,
      height: -5,
      scale: 0,
    },
  });
  expect(sanitized).toStrictEqual({
    top: 0,
    left: 0,
    width: 320,
    height: 568,
    scale: 1,
    centerX: 160,
    centerY: 284,
  });

  const baseline: ViewportBaseline = { width: 0, height: 0 };
  expect(
    evaluateVirtualKeyboardOpen(baseline, {
      layoutWidth: 390,
      innerWidth: 390,
      innerHeight: 844,
      visualViewport: null,
    }),
  ).toBe(false);
});
