import {
  computeActiveHeadingId,
  computeHeadingScrollTop,
  type HeadingPosition,
  type OutlineHeadingEntry,
} from "@/ui/editor/document-outline";

const STICKY_TOPBAR_SELECTOR = '[data-testid="topbar"]';
const ACTIVATION_OFFSET_PX = 32;
const SCROLL_TARGET_PADDING_PX = 16;
const BOTTOM_THRESHOLD_PX = 2;

export type EditorOutlineTarget = {
  getHeadings: () => OutlineHeadingEntry[];
  subscribe: (listener: () => void) => () => void;
  getHeadingElement: (headingId: string) => HTMLElement | null;
};

function measureStickyTopOffset(): number {
  if (typeof document === "undefined") return 0;
  const topbar = document.querySelector<HTMLElement>(STICKY_TOPBAR_SELECTOR);
  if (!topbar || getComputedStyle(topbar).position !== "sticky") return 0;
  const rect = topbar.getBoundingClientRect();
  return rect.height > 0 ? Math.max(0, rect.bottom) : 0;
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function scrollToHeadingElement(element: HTMLElement): void {
  const stickyOffset = measureStickyTopOffset();
  const top = computeHeadingScrollTop({
    elementTop: element.getBoundingClientRect().top,
    scrollY: window.scrollY,
    stickyOffset,
    padding: SCROLL_TARGET_PADDING_PX,
  });
  window.scrollTo({
    top,
    behavior: prefersReducedMotion() ? "instant" : "smooth",
  });
}

export function measureActiveOutlineHeading(
  headings: readonly OutlineHeadingEntry[],
  target: EditorOutlineTarget | null,
): string | null {
  if (!target || headings.length === 0) return null;
  const positions: HeadingPosition[] = [];
  for (const heading of headings) {
    const element = target.getHeadingElement(heading.id);
    if (!element) continue;
    positions.push({ id: heading.id, top: element.getBoundingClientRect().top });
  }
  const stickyOffset = measureStickyTopOffset();
  const scrollHeight = document.documentElement.scrollHeight;
  const atBottom =
    window.scrollY > 0 && window.scrollY + window.innerHeight >= scrollHeight - BOTTOM_THRESHOLD_PX;
  return computeActiveHeadingId(positions, {
    activationLine: stickyOffset + ACTIVATION_OFFSET_PX,
    viewportBottom: window.innerHeight,
    atBottom,
  });
}

/**
 * Scroll only the outline panel's own scroll container so the active item remains visible,
 * without disturbing window scroll position.
 */
export function keepOutlineItemVisible(container: HTMLElement, item: HTMLElement): void {
  if (container.scrollHeight <= container.clientHeight) return;
  const containerRect = container.getBoundingClientRect();
  const itemRect = item.getBoundingClientRect();
  const padding = 8;
  if (itemRect.top < containerRect.top + padding) {
    container.scrollTop -= containerRect.top + padding - itemRect.top;
  } else if (itemRect.bottom > containerRect.bottom - padding) {
    container.scrollTop += itemRect.bottom - (containerRect.bottom - padding);
  }
}

export function restoreOutlineFocus(fallback: HTMLElement | null): void {
  if (!fallback || !fallback.isConnected) return;
  if ("disabled" in fallback && Boolean(fallback.disabled)) return;
  if (fallback.getClientRects().length === 0) return;
  if (getComputedStyle(fallback).visibility !== "visible") return;
  fallback.focus();
}
