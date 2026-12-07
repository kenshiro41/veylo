import {
  absolutePositionToRelativePosition,
  ProsemirrorBinding,
  relativePositionToAbsolutePosition,
  ySyncPluginKey,
} from "y-prosemirror";
import type { editorSchema } from "@/ui/editor/checklist-accessibility.client";

type VeyloEditor = typeof editorSchema.BlockNoteEditor;
type SelectionBookmark = ReturnType<VeyloEditor["prosemirrorState"]["selection"]["getBookmark"]>;

export type SavedSelection = {
  bookmark: SelectionBookmark;
  anchor: number;
  head: number;
  blockId: string;
  relativeAnchor: unknown;
  relativeHead: unknown;
};

function getYSyncBinding(state: VeyloEditor["prosemirrorState"]): ProsemirrorBinding | undefined {
  const syncState: unknown = ySyncPluginKey.getState(state);
  if (typeof syncState === "object" && syncState !== null && "binding" in syncState) {
    if (syncState.binding instanceof ProsemirrorBinding) return syncState.binding;
  }
  return undefined;
}

function captureRelativePos(binding: ProsemirrorBinding | undefined, pos: number): unknown {
  if (!binding) return undefined;
  try {
    return absolutePositionToRelativePosition(pos, binding.type, binding.mapping);
  } catch {
    return undefined;
  }
}

/** Capture ProseMirror selection and optional Yjs relative positions before menu navigation. */
export function captureSelectionSnapshot(editor: VeyloEditor): SavedSelection {
  const { prosemirrorState } = editor;
  const { selection } = prosemirrorState;
  const binding = getYSyncBinding(prosemirrorState);
  return {
    bookmark: selection.getBookmark(),
    anchor: selection.anchor,
    head: selection.head,
    blockId: editor.getTextCursorPosition().block.id,
    relativeAnchor: captureRelativePos(binding, selection.anchor),
    relativeHead: captureRelativePos(binding, selection.head),
  };
}

function resolveRelativePos(
  binding: ProsemirrorBinding,
  relPos: unknown,
  docSize: number,
): number | undefined {
  if (relPos === undefined || relPos === null) return undefined;
  try {
    const pos = relativePositionToAbsolutePosition(
      binding.doc,
      binding.type,
      relPos,
      binding.mapping,
    );
    if (pos === null || pos < 0 || pos > docSize) return undefined;
    return pos;
  } catch {
    return undefined;
  }
}

function resolveRestoredPositions(
  editor: VeyloEditor,
  saved: SavedSelection,
): { anchor: number; head: number } | undefined {
  if (!editor.getBlock(saved.blockId)) return undefined;
  const state = editor.prosemirrorState;
  const docSize = state.doc.content.size;
  const binding = getYSyncBinding(state);
  if (binding && saved.relativeAnchor !== undefined && saved.relativeHead !== undefined) {
    const anchor = resolveRelativePos(binding, saved.relativeAnchor, docSize);
    const head = resolveRelativePos(binding, saved.relativeHead, docSize);
    if (anchor === undefined || head === undefined) return undefined;
    return { anchor, head };
  }
  return {
    anchor: Math.max(0, Math.min(docSize, saved.anchor)),
    head: Math.max(0, Math.min(docSize, saved.head)),
  };
}

function createSavedSelectionMappable(
  saved: SavedSelection,
  nextAnchor: number,
  nextHead: number,
  docSize: number,
): Parameters<SelectionBookmark["map"]>[0] {
  const map = (pos: number) => {
    if (pos === saved.anchor) return nextAnchor;
    if (pos === saved.head) return nextHead;
    return Math.max(0, Math.min(docSize, pos));
  };
  return {
    map,
    mapResult: (pos: number) => ({
      pos: map(pos),
      deleted: false,
      deletedBefore: false,
      deletedAfter: false,
      deletedAcross: false,
    }),
  };
}

function fallbackSelectionRestore(editor: VeyloEditor, blockId: string): void {
  const block = editor.getBlock(blockId);
  if (block) {
    editor.setTextCursorPosition(block, "end");
  }
}

/** Restore selection from snapshot using CRDT-shifted bounds or safe block fallback. */
export function restoreSelectionSnapshot(editor: VeyloEditor, saved: SavedSelection): void {
  const resolved = resolveRestoredPositions(editor, saved);
  if (!resolved) {
    fallbackSelectionRestore(editor, saved.blockId);
    return;
  }
  try {
    editor.transact((tr) => {
      const docSize = tr.doc.content.size;
      const nextAnchor = Math.max(0, Math.min(docSize, resolved.anchor));
      const nextHead = Math.max(0, Math.min(docSize, resolved.head));
      const mappable = createSavedSelectionMappable(saved, nextAnchor, nextHead, docSize);
      tr.setSelection(saved.bookmark.map(mappable).resolve(tr.doc));
    });
  } catch {
    fallbackSelectionRestore(editor, saved.blockId);
  }
}
