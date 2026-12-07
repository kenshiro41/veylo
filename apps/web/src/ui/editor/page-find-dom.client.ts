import { type PageSearchMatch, type ProseMirrorDocLike } from "@/ui/editor/page-find";

export const SEARCH_MATCH_HIGHLIGHT = "veylo-search-match";
export const SEARCH_ACTIVE_HIGHLIGHT = "veylo-search-active";

const TOP_CLEARANCE = 128;
const BOTTOM_CLEARANCE = 48;

export type EditorSearchTarget = {
  getDoc: () => ProseMirrorDocLike;
  domAtPos: (pos: number) => { node: Node; offset: number };
  subscribe: (listener: () => void) => () => void;
};

type BodyHighlightSyncInput = {
  target: EditorSearchTarget | null;
  doc: ProseMirrorDocLike | null;
  query: string;
  matches: readonly PageSearchMatch[];
  activeIndex: number;
};

export type BodyHighlightController = {
  sync: (input: BodyHighlightSyncInput) => void;
  clear: () => void;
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

function clearBodyHighlights() {
  if (!supportsCssHighlights()) return;
  CSS.highlights.delete(SEARCH_MATCH_HIGHLIGHT);
  CSS.highlights.delete(SEARCH_ACTIVE_HIGHLIGHT);
}

function setHighlight(name: string, ranges: readonly Range[], priority: number) {
  if (ranges.length === 0) {
    CSS.highlights.delete(name);
    return;
  }
  const highlight = new Highlight();
  for (const range of ranges) highlight.add(range);
  highlight.priority = priority;
  CSS.highlights.set(name, highlight);
}

function collectBodyRanges(
  target: EditorSearchTarget,
  matches: readonly PageSearchMatch[],
): Range[] {
  const ranges: Range[] = [];
  for (const match of matches) {
    if (match.kind !== "body") continue;
    const range = createBodyRange(target, match.from, match.to);
    if (range) ranges.push(range);
  }
  return ranges;
}

function applyActiveHighlight(target: EditorSearchTarget, match: PageSearchMatch | undefined) {
  const activeRange = match?.kind === "body" ? createBodyRange(target, match.from, match.to) : null;
  setHighlight(SEARCH_ACTIVE_HIGHLIGHT, activeRange ? [activeRange] : [], 2);
}

function hasSearchableInput({ target, doc, query, matches }: BodyHighlightSyncInput): boolean {
  return Boolean(target && doc && query.length > 0 && matches.length > 0);
}

export function createBodyHighlightController(): BodyHighlightController {
  let cachedTarget: EditorSearchTarget | null = null;
  let cachedDoc: ProseMirrorDocLike | null = null;
  let cachedQuery = "";

  const clear = () => {
    cachedTarget = null;
    cachedDoc = null;
    cachedQuery = "";
    clearBodyHighlights();
  };

  const sync = (input: BodyHighlightSyncInput) => {
    if (!supportsCssHighlights()) return;
    if (!hasSearchableInput(input) || !input.target) {
      clear();
      return;
    }
    const { target, doc, query, matches, activeIndex } = input;
    const sameSnapshot = target === cachedTarget && doc === cachedDoc && query === cachedQuery;
    if (!sameSnapshot) {
      setHighlight(SEARCH_MATCH_HIGHLIGHT, collectBodyRanges(target, matches), 1);
      cachedTarget = target;
      cachedDoc = doc;
      cachedQuery = query;
    }
    applyActiveHighlight(target, matches.at(activeIndex));
  };

  return { sync, clear };
}

function scrollTitleMatchIntoView(titleInput: HTMLInputElement | null) {
  if (!titleInput) return;
  titleInput.scrollIntoView({ block: "center", inline: "nearest" });
  const backdrop = titleInput.parentElement?.querySelector<HTMLElement>(
    "[data-search-title-backdrop]",
  );
  const activeMark = backdrop?.querySelector<HTMLElement>('[data-search-title-match="active"]');
  if (!backdrop || !activeMark) return;
  const maxScroll = Math.max(0, titleInput.scrollWidth - titleInput.clientWidth);
  if (maxScroll === 0) {
    titleInput.scrollLeft = 0;
    backdrop.scrollLeft = 0;
    return;
  }
  const markLeft = activeMark.offsetLeft;
  const markRight = markLeft + activeMark.offsetWidth;
  const viewWidth = titleInput.clientWidth;
  const margin = Math.min(24, Math.floor(viewWidth / 4));
  let nextScroll = titleInput.scrollLeft;
  if (markLeft < nextScroll + margin || markRight > nextScroll + viewWidth - margin) {
    nextScroll = Math.max(
      0,
      Math.min(maxScroll, Math.round(markLeft + activeMark.offsetWidth / 2 - viewWidth / 2)),
    );
  }
  titleInput.scrollLeft = nextScroll;
  backdrop.scrollLeft = titleInput.scrollLeft;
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
    scrollTitleMatchIntoView(titleInput);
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
