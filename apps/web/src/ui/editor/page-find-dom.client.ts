import { type PageSearchMatch, type ProseMirrorDocLike } from "@/ui/editor/page-find";

export const SEARCH_MATCH_HIGHLIGHT = "veylo-search-match";
export const SEARCH_ACTIVE_HIGHLIGHT = "veylo-search-active";

const MAX_HIGHLIGHT_RANGES = 1000;
const TOP_CLEARANCE = 128;
const BOTTOM_CLEARANCE = 48;

export type EditorSearchTarget = {
  getDoc: () => ProseMirrorDocLike;
  domAtPos: (pos: number) => { node: Node; offset: number };
  subscribe: (listener: () => void) => () => void;
};

function supportsCssHighlights(): boolean {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";
}

function createBodyRange(target: EditorSearchTarget, from: number, to: number): Range | null {
  try {
    const start = target.domAtPos(from);
    const end = target.domAtPos(to);
    const range = document.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    return range;
  } catch {
    return null;
  }
}

export function clearBodyHighlights() {
  if (!supportsCssHighlights()) return;
  CSS.highlights.delete(SEARCH_MATCH_HIGHLIGHT);
  CSS.highlights.delete(SEARCH_ACTIVE_HIGHLIGHT);
}

function collectBodyRanges(
  target: EditorSearchTarget,
  matches: readonly PageSearchMatch[],
  activeIndex: number,
): { matchRanges: Range[]; activeRange: Range | null } {
  const matchRanges: Range[] = [];
  let activeRange: Range | null = null;
  for (let index = 0; index < matches.length; index++) {
    const match = matches[index];
    if (match.kind !== "body") continue;
    const isActive = index === activeIndex;
    if (!isActive && matchRanges.length >= MAX_HIGHLIGHT_RANGES) continue;
    const range = createBodyRange(target, match.from, match.to);
    if (!range) continue;
    if (isActive) activeRange = range;
    if (matchRanges.length < MAX_HIGHLIGHT_RANGES) matchRanges.push(range);
  }
  return { matchRanges, activeRange };
}

function setHighlight(name: string, ranges: readonly Range[], priority: number) {
  if (ranges.length === 0) {
    CSS.highlights.delete(name);
    return;
  }
  const highlight = new Highlight(...ranges);
  highlight.priority = priority;
  CSS.highlights.set(name, highlight);
}

export function applyBodyHighlights(
  target: EditorSearchTarget | null,
  matches: readonly PageSearchMatch[],
  activeIndex: number,
) {
  if (!supportsCssHighlights()) return;
  if (!target || matches.length === 0) {
    clearBodyHighlights();
    return;
  }
  const { matchRanges, activeRange } = collectBodyRanges(target, matches, activeIndex);
  setHighlight(SEARCH_MATCH_HIGHLIGHT, matchRanges, 1);
  setHighlight(SEARCH_ACTIVE_HIGHLIGHT, activeRange ? [activeRange] : [], 2);
}

function scrollRangeIntoView(range: Range) {
  const rect = range.getBoundingClientRect();
  if (rect.height > 0 || rect.width > 0) {
    if (rect.top < TOP_CLEARANCE || rect.bottom > window.innerHeight - BOTTOM_CLEARANCE) {
      const targetTop = Math.max(0, window.scrollY + rect.top - window.innerHeight / 2);
      window.scrollTo({ top: targetTop, behavior: "auto" });
    }
    return;
  }
  const node = range.startContainer;
  const element = node instanceof Element ? node : node.parentElement;
  element?.scrollIntoView({ block: "center", inline: "nearest" });
}

export function scrollToActiveMatch({
  match,
  target,
  titleInput,
}: {
  match: PageSearchMatch | undefined;
  target: EditorSearchTarget | null;
  titleInput: HTMLInputElement | null;
}) {
  if (!match) return;
  if (match.kind === "title") {
    titleInput?.scrollIntoView({ block: "center", inline: "nearest" });
    return;
  }
  if (!target) return;
  const range = createBodyRange(target, match.from, match.to);
  if (range) scrollRangeIntoView(range);
}

export function hasOpenModalDialog(): boolean {
  return Boolean(
    document.querySelector(
      '[role="dialog"][aria-modal="true"]:not([hidden]), [role="alertdialog"]:not([hidden])',
    ),
  );
}

export function isPageFindShortcut(event: KeyboardEvent): boolean {
  if (event.isComposing || event.key === "Process") return false;
  if (event.altKey || event.shiftKey) return false;
  if (!event.ctrlKey && !event.metaKey) return false;
  return event.key.toLowerCase() === "f";
}

function isFocusableElement(element: HTMLElement | null): element is HTMLElement {
  if (!element || !element.isConnected) return false;
  if ("disabled" in element && Boolean(element.disabled)) return false;
  if (element.getClientRects().length === 0) return false;
  return getComputedStyle(element).visibility === "visible";
}

export function restoreSearchFocus(returnTarget: HTMLElement | null, fallback: HTMLElement | null) {
  const target = isFocusableElement(returnTarget)
    ? returnTarget
    : isFocusableElement(fallback)
      ? fallback
      : null;
  target?.focus();
}
