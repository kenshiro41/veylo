import { useBlockNoteEditor } from "@blocknote/react";
import { useEffect } from "react";

const ACTIVE_MOBILE_TOOLBAR_SELECTOR =
  '.bn-mobile-formatting-toolbar, [data-testid="compact-editor-dock"]';
const ACTIVE_STICKY_TOPBAR_SELECTOR = '[data-testid="topbar"]';
const CARET_CLEARANCE_PX = 10;
const MIN_SCROLL_DELTA_PX = 1;

export type CaretScrollBoundsInput = {
  caretTop: number;
  caretBottom: number;
  visibleTop: number;
  visibleBottom: number;
  clearancePx?: number;
};

/**
 * Compute the minimum document scroll delta needed to keep the caret inside
 * `[visibleTop + clearance, visibleBottom - clearance]`.
 * Returns `0` when the caret is already visible so typing does not cause jitter or jumps.
 */
export function computeCaretScrollDelta({
  caretTop,
  caretBottom,
  visibleTop,
  visibleBottom,
  clearancePx = CARET_CLEARANCE_PX,
}: CaretScrollBoundsInput): number {
  if (!Number.isFinite(caretTop) || !Number.isFinite(caretBottom)) return 0;
  const bandHeight = visibleBottom - visibleTop;
  if (!Number.isFinite(bandHeight) || bandHeight <= 0) return 0;
  const effectiveClearance = Math.min(clearancePx, Math.max(0, bandHeight / 4));
  const safeTop = visibleTop + effectiveClearance;
  const safeBottom = visibleBottom - effectiveClearance;
  if (caretBottom > safeBottom) {
    const down = caretBottom - safeBottom;
    return down >= MIN_SCROLL_DELTA_PX ? Math.ceil(down) : 0;
  }
  if (caretTop < safeTop) {
    const up = caretTop - safeTop;
    return Math.abs(up) >= MIN_SCROLL_DELTA_PX ? Math.floor(up) : 0;
  }
  return 0;
}

function rectToVerticalBounds(rect: DOMRect): { top: number; bottom: number } | null {
  return rect.height > 0 ? { top: rect.top, bottom: rect.bottom } : null;
}

function measureSelectionRect(editorDom: HTMLElement): { top: number; bottom: number } | null {
  const domSelection = window.getSelection();
  if (!domSelection || domSelection.rangeCount === 0) return null;
  const focusNode = domSelection.focusNode;
  if (!focusNode || !editorDom.contains(focusNode)) return null;
  const range = domSelection.getRangeAt(0);
  if (domSelection.isCollapsed) {
    return rectToVerticalBounds(range.getBoundingClientRect());
  }
  const focusRange = document.createRange();
  try {
    focusRange.setStart(focusNode, domSelection.focusOffset);
    focusRange.collapse(true);
    const focusBounds = rectToVerticalBounds(focusRange.getBoundingClientRect());
    if (focusBounds) return focusBounds;
  } catch {
    // Fall back to full range bounds when focusNode offset cannot collapse.
  }
  return rectToVerticalBounds(range.getBoundingClientRect());
}

function measureActiveCaretBounds(
  editorDom: HTMLElement,
  view: {
    composing: boolean;
    state: {
      selection: {
        empty: boolean;
        head: number;
        $from: { parent: { isTextblock: boolean } };
      };
    };
    coordsAtPos: (pos: number) => { top: number; bottom: number };
  },
): { top: number; bottom: number } | null {
  // During IME pre-edit composition, ProseMirror state lags behind the live DOM selection.
  if (view.composing) {
    const domRect = measureSelectionRect(editorDom);
    if (domRect) return domRect;
  }
  const { selection } = view.state;
  if (!selection.$from.parent.isTextblock) return null;
  // Do not fight native drag/long-press range selection handles unless IME is actively composing.
  if (!selection.empty && !view.composing) return null;
  try {
    const coords = view.coordsAtPos(selection.head);
    if (coords.bottom > coords.top) {
      return { top: coords.top, bottom: coords.bottom };
    }
  } catch {
    // Fall back to DOM selection rect.
  }
  return measureSelectionRect(editorDom);
}

function measureVisibleVerticalBand(viewport: VisualViewport | null): {
  visibleTop: number;
  visibleBottom: number;
} {
  const viewportBottom = viewport
    ? viewport.offsetTop + viewport.height
    : document.documentElement.clientHeight;
  let visibleTop = 0;
  let visibleBottom = viewportBottom;

  const topbar = document.querySelector<HTMLElement>(ACTIVE_STICKY_TOPBAR_SELECTOR);
  if (topbar && getComputedStyle(topbar).position === "sticky") {
    const rect = topbar.getBoundingClientRect();
    if (rect.height > 0 && rect.bottom > visibleTop && rect.top <= 4) {
      visibleTop = Math.max(visibleTop, rect.bottom);
    }
  }

  const toolbars = document.querySelectorAll<HTMLElement>(ACTIVE_MOBILE_TOOLBAR_SELECTOR);
  const scale = viewport?.scale ?? 1;
  for (const toolbar of toolbars) {
    if (toolbar.classList.contains("bn-mobile-formatting-toolbar") && toolbar.offsetHeight > 0) {
      // Mobile formatting toolbar animates via CSS transform (`transition: transform 0.2s`);
      // use its target visualViewport anchor so caret scrolling does not read mid-transition rects.
      visibleBottom = Math.min(visibleBottom, viewportBottom - toolbar.offsetHeight / scale);
      continue;
    }
    const rect = toolbar.getBoundingClientRect();
    if (rect.height > 0 && rect.width > 0) {
      visibleBottom = Math.min(visibleBottom, rect.top);
    }
  }
  return { visibleTop, visibleBottom };
}

/**
 * Keep the active mobile caret / IME pre-edit text visible between the sticky header
 * and the active mobile toolbar (`.bn-mobile-formatting-toolbar` or `compact-editor-dock`)
 * using minimal, non-jumping scroll adjustments.
 */
export function useKeepMobileCaretVisible(): void {
  const editor = useBlockNoteEditor();
  useEffect(() => {
    const viewport = window.visualViewport ?? null;
    let frame = 0;
    const revealCaret = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const editorDom = editor.domElement;
        if (!editorDom || !editor.isFocused()) return;
        const active = document.activeElement;
        // Skip while focus is inside an auxiliary input/combobox (insert menu, link form, math, search).
        if (active instanceof HTMLElement && active !== editorDom && !editorDom.contains(active)) {
          return;
        }
        // Skip when a modal dialog (e.g., mobile sidebar drawer or settings modal) is open on top.
        if (document.querySelector('[role="dialog"][aria-modal="true"]:not([hidden])')) {
          return;
        }
        const caret = measureActiveCaretBounds(editorDom, editor.prosemirrorView);
        if (!caret) return;
        const { visibleTop, visibleBottom } = measureVisibleVerticalBand(viewport);
        const delta = computeCaretScrollDelta({
          caretTop: caret.top,
          caretBottom: caret.bottom,
          visibleTop,
          visibleBottom,
        });
        if (delta !== 0) {
          window.scrollBy({ top: delta, behavior: "instant" });
        }
      });
    };

    const unsubscribeEditorChange = editor.onChange(revealCaret, false);
    const unsubscribeEditorSelection = editor.onSelectionChange(revealCaret, false);
    viewport?.addEventListener("resize", revealCaret);
    viewport?.addEventListener("scroll", revealCaret);
    window.addEventListener("resize", revealCaret);
    document.addEventListener("selectionchange", revealCaret);
    document.addEventListener("compositionupdate", revealCaret);
    document.addEventListener("input", revealCaret);
    revealCaret();

    return () => {
      cancelAnimationFrame(frame);
      unsubscribeEditorChange();
      unsubscribeEditorSelection();
      viewport?.removeEventListener("resize", revealCaret);
      viewport?.removeEventListener("scroll", revealCaret);
      window.removeEventListener("resize", revealCaret);
      document.removeEventListener("selectionchange", revealCaret);
      document.removeEventListener("compositionupdate", revealCaret);
      document.removeEventListener("input", revealCaret);
    };
  }, [editor]);
}
