import { createExtension } from "@blocknote/core";
import { useEffect, useState } from "react";
import {
  encodeSuggestionMark,
  parseSuggestionMark,
  type SuggestionKind,
  type SuggestionMark,
} from "@/application/pages/page-suggestions";
import type { VeyloEditor } from "@/ui/editor/editor-commands.client";
import {
  type TableActionEditor,
  setEditorTextSelection,
} from "@/ui/editor/editor-table-context.client";

export interface SuggestionModeController {
  isEnabled: () => boolean;
  getAuthorId: () => string | undefined;
  setState: (enabled: boolean, authorId: string | undefined) => void;
  resetBatch: () => void;
}

type SuggestionEditor = TableActionEditor & {
  prosemirrorState: VeyloEditor["prosemirrorState"];
  prosemirrorView: { readonly composing: boolean };
  transact: VeyloEditor["transact"];
};
type SuggestionBatch = {
  id: string;
  author: string;
  createdAt: number;
  lastPos: number;
  expiresAt: number;
};
type MarkLike = VeyloEditor["prosemirrorState"]["doc"]["marks"][number];
type MarkTypeLike = NonNullable<
  VeyloEditor["prosemirrorState"]["doc"]["type"]["schema"]["marks"][string]
>;
type TextSegment = {
  from: number;
  to: number;
  marks: readonly MarkLike[];
  parsed: SuggestionMark | undefined;
};
type PendingSpan = { startPos: number; batch: SuggestionBatch };

const BATCH_TIMEOUT_MS = 3000;

function getSuggestionMarkType(
  schema: VeyloEditor["prosemirrorState"]["doc"]["type"]["schema"],
): MarkTypeLike | undefined {
  const marks: Record<string, MarkTypeLike | undefined> = schema.marks;
  return marks.suggestion;
}

function findSuggestionMark(marks: readonly MarkLike[]): SuggestionMark | undefined {
  for (const mark of marks) {
    if (mark.type.name === "suggestion") return parseSuggestionMark(mark.attrs.stringValue);
  }
  return undefined;
}

function stripSuggestionMarks(marks: readonly MarkLike[]): MarkLike[] {
  return marks.filter((mark) => mark.type.name !== "suggestion");
}

function makeSuggestionMark(markType: MarkTypeLike, kind: SuggestionKind, batch: SuggestionBatch) {
  return markType.create({
    stringValue: encodeSuggestionMark({
      kind,
      id: batch.id,
      author: batch.author,
      createdAt: batch.createdAt,
    }),
  });
}

function collectTextSegments(
  doc: VeyloEditor["prosemirrorState"]["doc"],
  from: number,
  to: number,
): TextSegment[] {
  const segments: TextSegment[] = [];
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isText) return true;
    const segFrom = Math.max(pos, from);
    const segTo = Math.min(pos + node.nodeSize, to);
    if (segFrom < segTo) {
      segments.push({
        from: segFrom,
        to: segTo,
        marks: node.marks,
        parsed: findSuggestionMark(node.marks),
      });
    }
    return false;
  });
  return segments;
}

function createBatchTracker(controller: SuggestionModeController) {
  let activeBatch: SuggestionBatch | undefined;
  const reset = () => {
    activeBatch = undefined;
  };
  const acquire = (author: string, pos: number, forceFresh = false): SuggestionBatch => {
    const now = Date.now();
    if (
      !forceFresh &&
      activeBatch &&
      activeBatch.author === author &&
      activeBatch.lastPos === pos &&
      now <= activeBatch.expiresAt
    ) {
      activeBatch.expiresAt = now + BATCH_TIMEOUT_MS;
      return activeBatch;
    }
    activeBatch = {
      id: crypto.randomUUID(),
      author,
      createdAt: now,
      lastPos: pos,
      expiresAt: now + BATCH_TIMEOUT_MS,
    };
    return activeBatch;
  };
  controller.resetBatch = reset;
  return { acquire, reset };
}

function activeAuthor(
  editor: SuggestionEditor,
  controller: SuggestionModeController,
): string | undefined {
  return controller.isEnabled() && editor.isEditable ? controller.getAuthorId() : undefined;
}

function markSelectionAsDelete(editor: SuggestionEditor, authorId: string, batch: SuggestionBatch) {
  let insertPos = editor.prosemirrorState.selection.to;
  let startPos = editor.prosemirrorState.selection.from;
  editor.transact((tr) => {
    const markType = getSuggestionMarkType(tr.doc.type.schema);
    if (!markType) return;
    const { from, to } = tr.selection;
    startPos = from;
    const deleteMark = makeSuggestionMark(markType, "delete", batch);
    const ownInserts: TextSegment[] = [];
    for (const seg of collectTextSegments(tr.doc, from, to)) {
      if (seg.parsed?.kind === "insert" && seg.parsed.author === authorId) ownInserts.push(seg);
      else if (seg.parsed?.kind !== "delete") tr.addMark(seg.from, seg.to, deleteMark);
    }
    for (const seg of ownInserts.toReversed()) tr.delete(seg.from, seg.to);
    insertPos = tr.mapping.map(to, -1);
  });
  return { insertPos, startPos };
}

function applyInsertText(
  editor: SuggestionEditor,
  controller: SuggestionModeController,
  tracker: ReturnType<typeof createBatchTracker>,
  text: string,
): boolean {
  const authorId = activeAuthor(editor, controller);
  if (!authorId) return false;
  const { selection } = editor.prosemirrorState;
  const hasSelection = !selection.empty;
  const batch = tracker.acquire(authorId, selection.from, hasSelection);
  const baseMarks = stripSuggestionMarks(
    editor.prosemirrorState.storedMarks ?? selection.$from.marks(),
  );
  const insertPos = hasSelection
    ? markSelectionAsDelete(editor, authorId, batch).insertPos
    : selection.from;
  let nextPos = insertPos;
  editor.transact((tr) => {
    const markType = getSuggestionMarkType(tr.doc.type.schema);
    if (!markType) return;
    const insertMark = makeSuggestionMark(markType, "insert", batch);
    tr.insert(insertPos, tr.doc.type.schema.text(text, [...baseMarks, insertMark]));
    nextPos = insertPos + text.length;
  });
  batch.lastPos = nextPos;
  batch.expiresAt = Date.now() + BATCH_TIMEOUT_MS;
  setEditorTextSelection(editor, nextPos);
  return true;
}

function applySingleCharDelete(
  editor: SuggestionEditor,
  direction: "backward" | "forward",
  authorId: string,
  tracker: ReturnType<typeof createBatchTracker>,
): boolean {
  const { doc, selection } = editor.prosemirrorState;
  const { $from, from, to } = selection;
  if (!$from.parent.isTextblock) return false;
  const textSlice =
    direction === "backward"
      ? $from.parent.textBetween(0, $from.parentOffset)
      : $from.parent.textBetween($from.parentOffset, $from.parent.content.size);
  const targetChar =
    direction === "backward" ? Array.from(textSlice).at(-1) : Array.from(textSlice).at(0);
  if (!targetChar) return false;
  const stepLen = targetChar.length;
  const start = direction === "backward" ? from - stepLen : to;
  const end = direction === "backward" ? from : to + stepLen;
  if (start < 0 || end > doc.content.size || doc.textBetween(start, end) !== targetChar) {
    return false;
  }
  const segments = collectTextSegments(doc, start, end);
  const allOwnInsert =
    segments.length > 0 &&
    segments.every((seg) => seg.parsed?.kind === "insert" && seg.parsed.author === authorId);
  const allAlreadyDeleted =
    segments.length > 0 && segments.every((seg) => seg.parsed?.kind === "delete");
  const nextCursor = direction === "backward" ? start : end;
  if (allOwnInsert) {
    editor.transact((tr) => tr.delete(start, end));
    setEditorTextSelection(editor, start);
    return true;
  }
  if (allAlreadyDeleted) {
    setEditorTextSelection(editor, nextCursor);
    return true;
  }
  const batch = tracker.acquire(authorId, direction === "backward" ? end : start);
  editor.transact((tr) => {
    const markType = getSuggestionMarkType(tr.doc.type.schema);
    if (markType) tr.addMark(start, end, makeSuggestionMark(markType, "delete", batch));
  });
  batch.lastPos = nextCursor;
  batch.expiresAt = Date.now() + BATCH_TIMEOUT_MS;
  setEditorTextSelection(editor, nextCursor);
  return true;
}

function applyDeleteAction(
  editor: SuggestionEditor,
  direction: "backward" | "forward",
  controller: SuggestionModeController,
  tracker: ReturnType<typeof createBatchTracker>,
): boolean {
  const authorId = activeAuthor(editor, controller);
  if (!authorId) return false;
  const { selection } = editor.prosemirrorState;
  if (selection.empty) return applySingleCharDelete(editor, direction, authorId, tracker);
  const batch = tracker.acquire(authorId, selection.from, true);
  const { insertPos, startPos } = markSelectionAsDelete(editor, authorId, batch);
  const targetPos = direction === "backward" ? startPos : insertPos;
  batch.lastPos = targetPos;
  setEditorTextSelection(editor, targetPos);
  return true;
}

function markRangeAsInsert(editor: SuggestionEditor, span: PendingSpan): void {
  const endPos = editor.prosemirrorState.selection.to;
  if (endPos <= span.startPos) return;
  editor.transact((tr) => {
    const markType = getSuggestionMarkType(tr.doc.type.schema);
    if (!markType) return;
    const insertMark = makeSuggestionMark(markType, "insert", span.batch);
    const to = Math.min(endPos, tr.doc.content.size);
    for (const seg of collectTextSegments(tr.doc, span.startPos, to)) {
      if (!seg.parsed) tr.addMark(seg.from, seg.to, insertMark);
    }
  });
  span.batch.lastPos = endPos;
  span.batch.expiresAt = Date.now() + BATCH_TIMEOUT_MS;
}

function capturePendingSpan(
  editor: SuggestionEditor,
  controller: SuggestionModeController,
  tracker: ReturnType<typeof createBatchTracker>,
): PendingSpan | undefined {
  const authorId = activeAuthor(editor, controller);
  if (!authorId) return undefined;
  const { selection } = editor.prosemirrorState;
  const hasSelection = !selection.empty;
  const batch = tracker.acquire(authorId, selection.from, hasSelection);
  if (!hasSelection) return { startPos: selection.from, batch };
  const { insertPos } = markSelectionAsDelete(editor, authorId, batch);
  setEditorTextSelection(editor, insertPos);
  return { startPos: insertPos, batch };
}

function resolveDeleteDirection(inputType: string): "backward" | "forward" | undefined {
  if (inputType === "deleteContentBackward" || inputType === "deleteByCut") return "backward";
  if (inputType === "deleteContentForward") return "forward";
  return undefined;
}

function bindSuggestionListeners(
  dom: HTMLElement,
  editor: SuggestionEditor,
  controller: SuggestionModeController,
  tracker: ReturnType<typeof createBatchTracker>,
) {
  let pendingIme: PendingSpan | undefined;
  let pendingPaste: PendingSpan | undefined;
  const flushSpan = (span: PendingSpan | undefined) => {
    if (!span) return;
    queueMicrotask(() => {
      if (activeAuthor(editor, controller)) markRangeAsInsert(editor, span);
    });
  };
  const onBeforeInput = (event: InputEvent) => {
    if (editor.prosemirrorView.composing) return;
    if (event.inputType === "insertText" && event.data) {
      if (applyInsertText(editor, controller, tracker, event.data)) event.preventDefault();
      return;
    }
    const deleteDir = resolveDeleteDirection(event.inputType);
    if (deleteDir && applyDeleteAction(editor, deleteDir, controller, tracker)) {
      event.preventDefault();
      return;
    }
    if (event.inputType === "insertFromPaste" && !pendingPaste) {
      const span = capturePendingSpan(editor, controller, tracker);
      pendingPaste = span;
      queueMicrotask(() => {
        pendingPaste = undefined;
        if (activeAuthor(editor, controller) && span) markRangeAsInsert(editor, span);
      });
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (
      editor.prosemirrorView.composing ||
      event.isComposing ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      (event.key !== "Backspace" && event.key !== "Delete")
    ) {
      return;
    }
    const direction = event.key === "Backspace" ? "backward" : "forward";
    if (applyDeleteAction(editor, direction, controller, tracker)) event.preventDefault();
  };
  const onCompositionStart = () => {
    pendingIme = capturePendingSpan(editor, controller, tracker);
  };
  const onCompositionEnd = () => {
    const span = pendingIme;
    pendingIme = undefined;
    flushSpan(span);
  };
  const onPaste = () => {
    if (!pendingPaste) pendingPaste = capturePendingSpan(editor, controller, tracker);
    const span = pendingPaste;
    pendingPaste = undefined;
    flushSpan(span);
  };
  dom.addEventListener("beforeinput", onBeforeInput, true);
  dom.addEventListener("keydown", onKeyDown, true);
  dom.addEventListener("compositionstart", onCompositionStart, true);
  dom.addEventListener("compositionend", onCompositionEnd, true);
  dom.addEventListener("paste", onPaste, true);
  return () => {
    tracker.reset();
    dom.removeEventListener("beforeinput", onBeforeInput, true);
    dom.removeEventListener("keydown", onKeyDown, true);
    dom.removeEventListener("compositionstart", onCompositionStart, true);
    dom.removeEventListener("compositionend", onCompositionEnd, true);
    dom.removeEventListener("paste", onPaste, true);
  };
}

function createSuggestionModeController(): SuggestionModeController {
  let enabled = false;
  let authorId: string | undefined;
  return {
    isEnabled: () => enabled,
    getAuthorId: () => authorId,
    setState: (nextEnabled, nextAuthorId) => {
      enabled = nextEnabled;
      authorId = nextAuthorId;
    },
    resetBatch: () => {},
  };
}

function clearStoredSuggestionMark(editor: SuggestionEditor): void {
  if (!editor.isEditable) return;
  editor.transact((tr) => {
    const markType = getSuggestionMarkType(tr.doc.type.schema);
    if (markType) tr.removeStoredMark(markType);
  });
}

export function useSuggestionControllerSync(
  editor: SuggestionEditor,
  controller: SuggestionModeController,
  enabled: boolean,
  authorId: string | undefined,
): void {
  useEffect(() => {
    const wasEnabled = controller.isEnabled();
    controller.setState(enabled, authorId);
    if (wasEnabled && !enabled) {
      controller.resetBatch();
      clearStoredSuggestionMark(editor);
    }
  }, [authorId, controller, editor, enabled]);
}

function createSuggestionEditingExtension(controller: SuggestionModeController) {
  return createExtension(({ editor }) => {
    const tracker = createBatchTracker(controller);
    return {
      key: "suggestionEditing",
      mount: ({ dom }) => bindSuggestionListeners(dom, editor, controller, tracker),
    };
  })();
}

export function useSuggestionEditingExtension() {
  const [controller] = useState(createSuggestionModeController);
  const [extension] = useState(() => createSuggestionEditingExtension(controller));
  return { controller, extension };
}
