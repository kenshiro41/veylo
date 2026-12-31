import { useEffect, useState } from "react";

const VIRTUAL_KEYBOARD_INSET_PX = 120;
const ORIENTATION_WIDTH_RATIO_THRESHOLD = 0.2;
const ORIENTATION_MIN_DELTA_PX = 20;
const PINCH_ZOOM_SCALE_THRESHOLD = 1.05;

export const VISUAL_VIEWPORT_CSS_PROPERTIES = [
  "--vv-top",
  "--vv-left",
  "--vv-width",
  "--vv-height",
  "--vv-scale",
  "--vv-center-y",
  "--vv-center-x",
] as const;

export type ViewportBaseline = {
  width: number;
  height: number;
};

export type VisualViewportMetrics = {
  top: number;
  left: number;
  width: number;
  height: number;
  scale: number;
  centerX: number;
  centerY: number;
};

export type VisualViewportInput = {
  layoutWidth: number;
  innerWidth: number;
  innerHeight: number;
  visualViewport?: {
    offsetTop: number;
    offsetLeft: number;
    width: number;
    height: number;
    scale: number;
  } | null;
};

function sanitizePositive(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function sanitizeOffset(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/** Compute consistent visual-viewport metrics in layout CSS pixels. */
export function computeVisualViewportMetrics(input: VisualViewportInput): VisualViewportMetrics {
  const fallbackWidth = sanitizePositive(
    input.innerWidth,
    sanitizePositive(input.layoutWidth, 320),
  );
  const fallbackHeight = sanitizePositive(input.innerHeight, 568);
  const vv = input.visualViewport;
  if (!vv) {
    return {
      top: 0,
      left: 0,
      width: fallbackWidth,
      height: fallbackHeight,
      scale: 1,
      centerX: fallbackWidth / 2,
      centerY: fallbackHeight / 2,
    };
  }
  const top = sanitizeOffset(vv.offsetTop);
  const left = sanitizeOffset(vv.offsetLeft);
  const width = sanitizePositive(vv.width, fallbackWidth);
  const height = sanitizePositive(vv.height, fallbackHeight);
  const scale = sanitizePositive(vv.scale, 1);
  return {
    top,
    left,
    width,
    height,
    scale,
    centerX: left + width / 2,
    centerY: top + height / 2,
  };
}

/** Read current window + visualViewport metrics in a single coordinate space. */
export function readVisualViewportMetrics(): VisualViewportMetrics {
  if (typeof window === "undefined") {
    return {
      top: 0,
      left: 0,
      width: 1024,
      height: 768,
      scale: 1,
      centerX: 512,
      centerY: 384,
    };
  }
  return computeVisualViewportMetrics({
    layoutWidth: document.documentElement.clientWidth,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    visualViewport: window.visualViewport,
  });
}

/**
 * Determine whether the virtual keyboard is open relative to the orientation baseline.
 * Normalizes `visualViewport.height * scale` so pinch-zoom does not trigger false positives,
 * and uses `documentElement.clientWidth` (falling back to `innerWidth`) so Android visual-width
 * wobble during pinch does not reset the baseline to a keyboard-shrunk height.
 */
export function evaluateVirtualKeyboardOpen(
  baseline: ViewportBaseline,
  input: VisualViewportInput,
): boolean {
  const layoutWidth = sanitizePositive(input.layoutWidth, sanitizePositive(input.innerWidth, 0));
  const innerHeight = sanitizePositive(input.innerHeight, 0);
  const vv = input.visualViewport;
  const scale = sanitizePositive(vv?.scale ?? 1, 1);
  const zoomed = scale > PINCH_ZOOM_SCALE_THRESHOLD;
  const vvHeight = sanitizePositive(vv?.height ?? innerHeight, innerHeight) * scale;
  const fullHeight = zoomed ? innerHeight : Math.max(innerHeight, vvHeight);
  const orientationThreshold = Math.max(
    ORIENTATION_MIN_DELTA_PX,
    baseline.width * ORIENTATION_WIDTH_RATIO_THRESHOLD,
  );
  if (baseline.width === 0 || Math.abs(layoutWidth - baseline.width) > orientationThreshold) {
    baseline.width = layoutWidth;
    baseline.height = fullHeight;
  } else if (!zoomed && fullHeight > baseline.height) {
    baseline.height = fullHeight;
  }
  const inset = Math.max(innerHeight - vvHeight, baseline.height - vvHeight);
  return inset >= VIRTUAL_KEYBOARD_INSET_PX;
}

function readWindowViewportInput(): VisualViewportInput {
  return {
    layoutWidth: document.documentElement.clientWidth,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    visualViewport: window.visualViewport,
  };
}

function formatPx(value: number): string {
  return `${Math.round(value * 100) / 100}px`;
}

function publishMetricsToRoot(root: HTMLElement, metrics: VisualViewportMetrics): void {
  root.style.setProperty("--vv-top", formatPx(metrics.top));
  root.style.setProperty("--vv-left", formatPx(metrics.left));
  root.style.setProperty("--vv-width", formatPx(metrics.width));
  root.style.setProperty("--vv-height", formatPx(metrics.height));
  root.style.setProperty("--vv-scale", String(Math.round(metrics.scale * 1000) / 1000));
  root.style.setProperty("--vv-center-x", formatPx(metrics.centerX));
  root.style.setProperty("--vv-center-y", formatPx(metrics.centerY));
}

function clearMetricsFromRoot(root: HTMLElement): void {
  for (const prop of VISUAL_VIEWPORT_CSS_PROPERTIES) {
    root.style.removeProperty(prop);
  }
}

let activeCssPublishers = 0;

/**
 * Subscribe `document.documentElement` to `visualViewport` resize/scroll and `window` resize,
 * keeping `--vv-*` CSS custom properties synchronized without triggering React re-renders.
 */
export function startVisualViewportCssSync(): () => void {
  if (typeof window === "undefined") return () => {};
  const root = document.documentElement;
  const vv = window.visualViewport;
  let frame = 0;
  const syncNow = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    publishMetricsToRoot(root, readVisualViewportMetrics());
  };
  const scheduleSync = () => {
    if (frame !== 0) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      publishMetricsToRoot(root, readVisualViewportMetrics());
    });
  };

  activeCssPublishers++;
  syncNow();

  vv?.addEventListener("resize", syncNow);
  vv?.addEventListener("scroll", scheduleSync);
  window.addEventListener("resize", syncNow);
  window.addEventListener("orientationchange", syncNow);

  return () => {
    cancelAnimationFrame(frame);
    vv?.removeEventListener("resize", syncNow);
    vv?.removeEventListener("scroll", scheduleSync);
    window.removeEventListener("resize", syncNow);
    window.removeEventListener("orientationchange", syncNow);
    activeCssPublishers = Math.max(0, activeCssPublishers - 1);
    if (activeCssPublishers === 0) {
      clearMetricsFromRoot(root);
    }
  };
}

/** Synchronize root `--vv-*` CSS properties for the lifetime of the mounted shell. */
export function useVisualViewportCssVars(): void {
  useEffect(() => startVisualViewportCssSync(), []);
}

/** Track virtual keyboard open/close state on compact viewports without re-rendering on pan/scroll. */
export function useVirtualKeyboardOpen(enabled: boolean): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    const baseline: ViewportBaseline = { width: 0, height: 0 };
    const update = () => {
      setOpen(evaluateVirtualKeyboardOpen(baseline, readWindowViewportInput()));
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("orientationchange", update);
    window.visualViewport?.addEventListener("resize", update);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("orientationchange", update);
      window.visualViewport?.removeEventListener("resize", update);
    };
  }, [enabled]);
  return enabled && open;
}
