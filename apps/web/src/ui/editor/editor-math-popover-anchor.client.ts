import { useEffect } from "react";
import {
  type ActiveInlineMathEdit,
  closeInlineMathEdit,
} from "@/application/pages/editor-math-state.client";
import { INLINE_MATH_TYPE, normalizeMathLatex } from "@/application/pages/math-model";
import type { VeyloEditor } from "@/ui/editor/editor-commands.client";
import { readVisualViewportMetrics } from "@/ui/hooks/use-visual-viewport";

const POPOVER_PADDING = 8;
const POPOVER_GAP = 6;
const POPOVER_WIDTH = 300;
const FALLBACK_POPOVER_HEIGHT = 170;

type EditorTransaction = Parameters<Parameters<VeyloEditor["onChange"]>[0]>[1]["tr"];

export function applyPopoverPosition(wrapper: HTMLDivElement, anchor: HTMLElement): void {
  const rect = anchor.getBoundingClientRect();
  const vv = readVisualViewportMetrics();
  const minLeft = vv.left + POPOVER_PADDING;
  const maxRight = vv.left + vv.width - POPOVER_PADDING;
  const minTop = vv.top + POPOVER_PADDING;
  const mobileToolbar = anchor.ownerDocument.querySelector(
    '.bn-mobile-formatting-toolbar, [data-testid="compact-editor-dock"]',
  );
  const toolbarTop = mobileToolbar?.getBoundingClientRect().top;
  const viewportBottom = Math.min(vv.top + vv.height, toolbarTop ?? vv.top + vv.height);
  const maxBottom = Math.max(minTop, viewportBottom - POPOVER_PADDING);
  const availableHeight = Math.max(0, maxBottom - minTop);
  wrapper.style.maxHeight = availableHeight > 0 ? `${availableHeight}px` : "";
  const popoverRect = wrapper.getBoundingClientRect();
  const fallbackWidth = Math.min(POPOVER_WIDTH, Math.max(220, maxRight - minLeft));
  const width = popoverRect.width > 0 ? popoverRect.width : fallbackWidth;
  const height = popoverRect.height > 0 ? popoverRect.height : FALLBACK_POPOVER_HEIGHT;
  const belowTop = rect.bottom + POPOVER_GAP;
  const spaceBelow = maxBottom - belowTop;
  const spaceAbove = rect.top - POPOVER_GAP - minTop;
  let top: number;
  if (height <= spaceBelow) {
    top = belowTop;
  } else if (height <= spaceAbove) {
    top = rect.top - POPOVER_GAP - height;
  } else if (spaceAbove > spaceBelow) {
    top = rect.top - POPOVER_GAP - height;
  } else {
    top = belowTop;
  }
  top = Math.max(minTop, Math.min(top, Math.max(minTop, maxBottom - height)));
  const left = Math.max(minLeft, Math.min(rect.left, Math.max(minLeft, maxRight - width)));
  wrapper.style.top = `${top}px`;
  wrapper.style.left = `${left}px`;
}

export function isExpectedInlineMathNode(
  editor: VeyloEditor,
  pos: number,
  expectedLatex: string,
): boolean {
  const node = editor.prosemirrorView.state.doc.nodeAt(pos);
  return (
    node?.type.name === INLINE_MATH_TYPE && normalizeMathLatex(node.attrs.latex) === expectedLatex
  );
}

function updateInlineMathNode(
  editor: VeyloEditor,
  pos: number,
  expectedLatex: string,
  latex: string,
): void {
  const view = editor.prosemirrorView;
  const node = view.state.doc.nodeAt(pos);
  if (
    !node ||
    node.type.name !== INLINE_MATH_TYPE ||
    normalizeMathLatex(node.attrs.latex) !== expectedLatex
  ) {
    return;
  }
  const tr = view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, latex });
  view.dispatch(tr);
  editor.focus();
}

function deleteInlineMathNode(editor: VeyloEditor, pos: number, expectedLatex: string): void {
  const view = editor.prosemirrorView;
  const node = view.state.doc.nodeAt(pos);
  if (
    !node ||
    node.type.name !== INLINE_MATH_TYPE ||
    normalizeMathLatex(node.attrs.latex) !== expectedLatex
  ) {
    return;
  }
  const tr = view.state.tr.delete(pos, pos + node.nodeSize);
  view.dispatch(tr);
  editor.focus();
}

function resolveTrackedPosition(tx: EditorTransaction, pos: number): number | undefined {
  if (!tx.docChanged) return pos;
  const trackedNode = tx.before.nodeAt(pos);
  const start = tx.mapping.mapResult(pos, 1);
  const end = tx.mapping.mapResult(pos + 1, -1);
  if (!start.deleted && !end.deleted && end.pos - start.pos === 1) return start.pos;
  if (trackedNode?.type.name !== INLINE_MATH_TYPE) return undefined;
  const matches: number[] = [];
  tx.doc.descendants((node, nodePos) => {
    if (node === trackedNode) matches.push(nodePos);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export function useAnchoredDismiss(
  editor: VeyloEditor,
  edit: ActiveInlineMathEdit,
  wrapperRef: { current: HTMLDivElement | null },
  trackedPosRef: { current: number },
) {
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const path = event.composedPath();
      if (path.includes(edit.anchor)) return;
      if (wrapperRef.current && path.includes(wrapperRef.current)) return;
      closeInlineMathEdit(editor);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    const unsub = editor.onChange((_changedEditor, ctx) => {
      let nextPos = trackedPosRef.current;
      let docChanged = false;
      for (const tx of [ctx.tr, ...ctx.appendedTransactions]) {
        if (!tx.docChanged) continue;
        docChanged = true;
        const resolved = resolveTrackedPosition(tx, nextPos);
        if (resolved === undefined) {
          closeInlineMathEdit(editor);
          return;
        }
        nextPos = resolved;
      }
      if (!edit.anchor.isConnected || !isExpectedInlineMathNode(editor, nextPos, edit.latex)) {
        closeInlineMathEdit(editor);
        return;
      }
      trackedPosRef.current = nextPos;
      if (docChanged && wrapperRef.current) {
        applyPopoverPosition(wrapperRef.current, edit.anchor);
      }
    }, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      unsub();
    };
  }, [edit, editor, wrapperRef, trackedPosRef]);
}

export function useEditInlineMathCallbacks(
  editor: VeyloEditor,
  edit: ActiveInlineMathEdit,
  trackedPosRef: { current: number },
) {
  const handleCommit = (latex: string) => {
    updateInlineMathNode(editor, trackedPosRef.current, edit.latex, latex);
    closeInlineMathEdit(editor);
  };
  const handleCancel = () => {
    closeInlineMathEdit(editor);
    if (edit.anchor.isConnected) edit.anchor.focus();
    else editor.focus();
  };
  const handleDelete = () => {
    deleteInlineMathNode(editor, trackedPosRef.current, edit.latex);
    closeInlineMathEdit(editor);
  };
  return { handleCommit, handleCancel, handleDelete };
}
