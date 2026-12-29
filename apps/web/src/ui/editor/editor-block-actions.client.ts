import { blockHasType } from "@blocknote/core";
import type { BlockTypeSelectItem } from "@blocknote/react";
import { yUndoPluginKey } from "y-prosemirror";
import {
  type CalloutVariant,
  normalizeCalloutVariant,
} from "@/application/pages/editor-block-models";
import { stripBlockIds, type VeyloBlock } from "@/ui/editor/editor-block-clone";
import {
  getEditorBlockTypeSelectItems,
  type VeyloEditor,
} from "@/ui/editor/editor-commands.client";

export type { VeyloBlock };

export type EditorHistoryState = {
  canUndo: boolean;
  canRedo: boolean;
};

export type BlockColor =
  | "default"
  | "gray"
  | "brown"
  | "red"
  | "orange"
  | "yellow"
  | "green"
  | "blue"
  | "purple"
  | "pink";

export type BlockActionCapabilities = {
  block: VeyloBlock | null;
  canTurnInto: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  canNest: boolean;
  canUnnest: boolean;
  canChangeColor: boolean;
  isFileBlock: boolean;
  isChecklist: boolean;
  isCallout: boolean;
  isTable: boolean;
  supportsInlineStyles: boolean;
  supportsTextAlign: boolean;
};

const FILE_BLOCK_TYPES = new Set(["image", "video", "audio", "file"]);
const TURN_INTO_EXCLUDED_TYPES = new Set([
  "codeBlock",
  "table",
  "tableOfContents",
  "math",
  "divider",
  "pageBreak",
]);

function isHistoryEventGroup(value: unknown): value is { eventCount: number } {
  return (
    typeof value === "object" &&
    value !== null &&
    "eventCount" in value &&
    typeof value.eventCount === "number"
  );
}

function readNonCollaborativeHistory(editor: VeyloEditor): EditorHistoryState | null {
  for (const plugin of editor.prosemirrorState.plugins) {
    const key = "key" in plugin && typeof plugin.key === "string" ? plugin.key : undefined;
    if (!key?.startsWith("history$")) continue;
    const rawState: unknown = plugin.getState(editor.prosemirrorState);
    if (typeof rawState !== "object" || rawState === null) return null;
    const done = "done" in rawState ? rawState.done : undefined;
    const undone = "undone" in rawState ? rawState.undone : undefined;
    return {
      canUndo: isHistoryEventGroup(done) && done.eventCount > 0,
      canRedo: isHistoryEventGroup(undone) && undone.eventCount > 0,
    };
  }
  return null;
}

/** Read undo/redo availability from Yjs UndoManager or ProseMirror history fallback. */
export function getEditorHistoryState(editor: VeyloEditor): EditorHistoryState {
  const undoManager = yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager;
  if (undoManager) {
    return {
      canUndo: undoManager.undoStack.length > 0,
      canRedo: undoManager.redoStack.length > 0,
    };
  }
  return readNonCollaborativeHistory(editor) ?? { canUndo: false, canRedo: false };
}

/** Undo one editing step while keeping editor focus active for continued input. */
export function runEditorUndo(editor: VeyloEditor): boolean {
  const changed = editor.undo();
  editor.focus();
  return changed;
}

/** Redo one editing step while keeping editor focus active for continued input. */
export function runEditorRedo(editor: VeyloEditor): boolean {
  const changed = editor.redo();
  editor.focus();
  return changed;
}

/** Check whether the active block at the text cursor is a checklist item. */
export function isChecklistBlockActive(editor: VeyloEditor): boolean {
  return editor.getTextCursorPosition().block.type === "checkListItem";
}

function canConvertToChecklist(editor: VeyloEditor, block: VeyloBlock): boolean {
  if (TURN_INTO_EXCLUDED_TYPES.has(block.type) || FILE_BLOCK_TYPES.has(block.type)) return false;
  return editor.schema.blockSchema[block.type].content === "inline";
}

/** Toggle the current block to/from checkListItem, or insert one after non-text blocks. */
export function toggleEditorChecklist(editor: VeyloEditor): void {
  const block = editor.getTextCursorPosition().block;
  if (block.type === "checkListItem") {
    editor.updateBlock(block, { type: "paragraph" });
    editor.setTextCursorPosition(block, "end");
    editor.focus();
    return;
  }
  if (canConvertToChecklist(editor, block)) {
    editor.updateBlock(block, { type: "checkListItem" });
    editor.setTextCursorPosition(block, "end");
    editor.focus();
    return;
  }
  const [inserted] = editor.insertBlocks([{ type: "checkListItem" }], block, "after");
  editor.setTextCursorPosition(inserted, "end");
  editor.focus();
}

function hasNextOrAncestorNext(editor: VeyloEditor, block: VeyloBlock): boolean {
  let current: VeyloBlock | undefined = block;
  while (current) {
    if (editor.getNextBlock(current)) return true;
    current = editor.getParentBlock(current);
  }
  return false;
}

function focusBlockCursor(
  editor: VeyloEditor,
  block: { id: string; type: VeyloBlock["type"] },
): void {
  if (editor.schema.blockSchema[block.type].content === "inline") {
    editor.setTextCursorPosition(block.id, "end");
  } else {
    editor.setTextCursorPosition(block.id);
  }
}

/** Compute enabled/disabled capabilities for the target (or cursor) block. */
export function getBlockActionCapabilities(
  editor: VeyloEditor,
  targetBlockId?: string,
): BlockActionCapabilities {
  const cursorBlock = editor.getTextCursorPosition().block;
  const block =
    targetBlockId !== undefined ? (editor.getBlock(targetBlockId) ?? null) : cursorBlock;
  if (!block) {
    return {
      block: null,
      canTurnInto: false,
      canMoveUp: false,
      canMoveDown: false,
      canNest: false,
      canUnnest: false,
      canChangeColor: false,
      isFileBlock: false,
      isChecklist: false,
      isCallout: false,
      isTable: false,
      supportsInlineStyles: false,
      supportsTextAlign: false,
    };
  }
  const isCursorBlock = block.id === cursorBlock.id;
  const turnIntoItems = getEditorBlockTypeSelectItems(editor);
  const canTurnInto = turnIntoItems.some((item) => item.type === block.type);
  const canChangeColor =
    blockHasType(block, editor, block.type, { textColor: "string" }) ||
    blockHasType(block, editor, block.type, { backgroundColor: "string" });
  return {
    block,
    canTurnInto,
    canMoveUp: Boolean(editor.getPrevBlock(block) || editor.getParentBlock(block)),
    canMoveDown: hasNextOrAncestorNext(editor, block),
    canNest: isCursorBlock ? editor.canNestBlock() : Boolean(editor.getPrevBlock(block)),
    canUnnest: isCursorBlock ? editor.canUnnestBlock() : Boolean(editor.getParentBlock(block)),
    canChangeColor,
    isFileBlock: FILE_BLOCK_TYPES.has(block.type),
    isChecklist: block.type === "checkListItem",
    isCallout: block.type === "callout",
    isTable: block.type === "table",
    supportsInlineStyles:
      editor.schema.blockSchema[block.type].content === "inline" || block.type === "table",
    supportsTextAlign: blockHasType(block, editor, block.type, { textAlignment: "string" }),
  };
}

function collectDescendantIds(block: VeyloBlock, out: Set<string>): void {
  for (const child of block.children) {
    out.add(child.id);
    collectDescendantIds(child, out);
  }
}

/** Return deduplicated top-level blocks in the current selection, or the cursor block if collapsed. */
export function getSelectedTopLevelBlocks(editor: VeyloEditor): VeyloBlock[] {
  const selected = editor.getSelection()?.blocks;
  if (!selected || selected.length <= 1) {
    return [editor.getTextCursorPosition().block];
  }
  const covered = new Set<string>();
  const topLevel: VeyloBlock[] = [];
  for (const block of selected) {
    if (covered.has(block.id)) continue;
    topLevel.push(block);
    collectDescendantIds(block, covered);
  }
  return topLevel.length > 0 ? topLevel : [editor.getTextCursorPosition().block];
}

function resolveActionBlocks(editor: VeyloEditor, targetBlockId?: string): VeyloBlock[] {
  const selected = getSelectedTopLevelBlocks(editor);
  if (targetBlockId === undefined) return selected;
  if (selected.length > 1 && selected.some((block) => block.id === targetBlockId)) {
    return selected;
  }
  const target = editor.getBlock(targetBlockId);
  return target ? [target] : [];
}

/** Duplicate the target block (or selected top-level blocks) immediately below with fresh IDs in one undo step. */
export function duplicateEditorBlock(editor: VeyloEditor, targetBlockId?: string): void {
  const targets = resolveActionBlocks(editor, targetBlockId);
  const anchor = targets.at(-1);
  if (!anchor) return;
  const clones = targets.map((block) => stripBlockIds(block));
  const inserted = editor.insertBlocks(clones, anchor, "after");
  const lastInserted = inserted.at(-1);
  if (lastInserted) {
    focusBlockCursor(editor, { id: lastInserted.id, type: anchor.type });
  }
  editor.focus();
}

/**
 * Move the target or currently selected block(s) up or down.
 * Intentionally places the cursor at `"end"` for single inline blocks after moving, matching
 * `duplicateEditorBlock` and `toggleEditorChecklist` so typing can continue cleanly.
 */
export function moveEditorBlock(
  editor: VeyloEditor,
  direction: "up" | "down",
  targetBlockId?: string,
): void {
  const selected = getSelectedTopLevelBlocks(editor);
  if (targetBlockId === undefined && selected.length > 1) {
    if (direction === "up") editor.moveBlocksUp();
    else editor.moveBlocksDown();
    editor.focus();
    return;
  }
  const blockId = targetBlockId ?? editor.getTextCursorPosition().block.id;
  if (direction === "up") editor.moveBlocksUp(blockId);
  else editor.moveBlocksDown(blockId);
  const moved = editor.getBlock(blockId);
  if (moved) {
    focusBlockCursor(editor, moved);
  }
  editor.focus();
}

function toHeadingProps(props?: BlockTypeSelectItem["props"]) {
  const level = props?.level;
  const validLevel: 1 | 2 | 3 | 4 | 5 | 6 =
    level === 1 || level === 2 || level === 3 || level === 4 || level === 5 || level === 6
      ? level
      : 1;
  return typeof props?.isToggleable === "boolean"
    ? { level: validLevel, isToggleable: props.isToggleable }
    : { level: validLevel };
}

/** Change block type/props while keeping focus in the editor. */
export function turnBlockInto(
  editor: VeyloEditor,
  targetBlockId: string,
  item: Pick<BlockTypeSelectItem, "type" | "props">,
): void {
  const target = editor.getBlock(targetBlockId);
  if (!target) return;
  switch (item.type) {
    case "paragraph":
      editor.updateBlock(target, { type: "paragraph" });
      break;
    case "heading":
      editor.updateBlock(target, { type: "heading", props: toHeadingProps(item.props) });
      break;
    case "bulletListItem":
      editor.updateBlock(target, { type: "bulletListItem" });
      break;
    case "numberedListItem":
      editor.updateBlock(target, { type: "numberedListItem" });
      break;
    case "checkListItem":
      editor.updateBlock(target, { type: "checkListItem" });
      break;
    case "toggleListItem":
      editor.updateBlock(target, { type: "toggleListItem" });
      break;
    case "quote":
      editor.updateBlock(target, { type: "quote" });
      break;
    case "callout":
      editor.updateBlock(target, {
        type: "callout",
        props: { variant: normalizeCalloutVariant(item.props?.variant) },
      });
      break;
    default:
      return;
  }
  editor.focus();
}

/** Update the semantic variant of a callout block in one undo step. */
export function setCalloutVariant(
  editor: VeyloEditor,
  blockId: string,
  variant: CalloutVariant,
): void {
  const block = editor.getBlock(blockId);
  if (!block || block.type !== "callout") return;
  editor.updateBlock(block, { type: "callout", props: { variant } });
  editor.focus();
}

/** Update text alignment on the target (or active) block when supported by its schema. */
export function setBlockTextAlignment(
  editor: VeyloEditor,
  alignment: "left" | "center" | "right",
  targetBlockId?: string,
): void {
  const block =
    targetBlockId !== undefined
      ? editor.getBlock(targetBlockId)
      : editor.getTextCursorPosition().block;
  if (!block || !blockHasType(block, editor, block.type, { textAlignment: "string" })) return;
  editor.updateBlock(block, { props: { textAlignment: alignment } });
  editor.focus();
}

/** Update text or background color on a target block when supported by its schema. */
export function setBlockColor(
  editor: VeyloEditor,
  blockId: string,
  kind: "text" | "background",
  color: BlockColor,
): void {
  const block = editor.getBlock(blockId);
  if (!block) return;
  if (kind === "text" && blockHasType(block, editor, block.type, { textColor: "string" })) {
    editor.updateBlock(block, { props: { textColor: color } });
  } else if (
    kind === "background" &&
    blockHasType(block, editor, block.type, { backgroundColor: "string" })
  ) {
    editor.updateBlock(block, { props: { backgroundColor: color } });
  }
  editor.focus();
}

/** Remove the target block (or selected top-level blocks) and move focus back to an adjacent block. */
export function deleteEditorBlock(editor: VeyloEditor, targetBlockId?: string): void {
  const targets = resolveActionBlocks(editor, targetBlockId);
  const first = targets.at(0);
  const last = targets.at(-1);
  if (!first || !last) return;
  const fallback =
    editor.getPrevBlock(first) ?? editor.getNextBlock(last) ?? editor.getParentBlock(first);
  editor.removeBlocks(targets);
  if (fallback && editor.getBlock(fallback.id)) {
    focusBlockCursor(editor, fallback);
  }
  editor.focus();
}

function selectTargetForNesting(editor: VeyloEditor, targetBlockId?: string): boolean {
  if (targetBlockId === undefined) return true;
  if (editor.getTextCursorPosition().block.id === targetBlockId) return true;
  const target = editor.getBlock(targetBlockId);
  if (!target) return false;
  focusBlockCursor(editor, target);
  return true;
}

/** Nest (indent) the target (or current) block when permitted by BlockNote. */
export function nestEditorBlock(editor: VeyloEditor, targetBlockId?: string): void {
  if (!selectTargetForNesting(editor, targetBlockId) || !editor.canNestBlock()) return;
  editor.nestBlock();
  editor.focus();
}

/** Unnest (outdent) the target (or current) block when permitted by BlockNote. */
export function unnestEditorBlock(editor: VeyloEditor, targetBlockId?: string): void {
  if (!selectTargetForNesting(editor, targetBlockId) || !editor.canUnnestBlock()) return;
  editor.unnestBlock();
  editor.focus();
}

export type MediaWidthRatio = 0.5 | 0.75 | 1;

/** Apply a non-drag width preset to an image or video block in one undo step. */
export function setMediaPreviewWidth(
  editor: VeyloEditor,
  blockId: string,
  ratio: MediaWidthRatio,
): void {
  const block = editor.getBlock(blockId);
  if (!block || (block.type !== "image" && block.type !== "video")) return;
  const measuredWidth = editor.domElement?.firstElementChild?.clientWidth ?? 0;
  const containerWidth = measuredWidth > 0 ? measuredWidth : 640;
  const previewWidth = Math.max(64, Math.round(containerWidth * ratio));
  if (block.type === "image") {
    editor.updateBlock(block, { type: "image", props: { previewWidth } });
  } else {
    editor.updateBlock(block, { type: "video", props: { previewWidth } });
  }
  editor.focus();
}
