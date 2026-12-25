import type { Block, PartialBlock } from "@blocknote/core";
import { blockHasType } from "@blocknote/core";
import type { BlockTypeSelectItem } from "@blocknote/react";
import { yUndoPluginKey } from "y-prosemirror";
import type { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import {
  getEditorBlockTypeSelectItems,
  type VeyloEditor,
} from "@/ui/editor/editor-commands.client";

export type VeyloBlock = Block<
  typeof editorSchema.blockSchema,
  typeof editorSchema.inlineContentSchema,
  typeof editorSchema.styleSchema
>;

type VeyloPartialBlock = PartialBlock<
  typeof editorSchema.blockSchema,
  typeof editorSchema.inlineContentSchema,
  typeof editorSchema.styleSchema
>;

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
  supportsInlineStyles: boolean;
  supportsTextAlign: boolean;
};

const FILE_BLOCK_TYPES = new Set(["image", "video", "audio", "file"]);
const TURN_INTO_EXCLUDED_TYPES = new Set(["codeBlock", "table", "divider", "pageBreak"]);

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
    supportsInlineStyles: editor.schema.blockSchema[block.type].content === "inline",
    supportsTextAlign: blockHasType(block, editor, block.type, { textAlignment: "string" }),
  };
}

function cloneChildren(block: VeyloBlock): { children?: VeyloPartialBlock[] } {
  return block.children.length > 0 ? { children: block.children.map(stripBlockIds) } : {};
}

function cloneListOrQuoteBlock(block: VeyloBlock): VeyloPartialBlock | null {
  const children = cloneChildren(block);
  if (block.type === "bulletListItem") {
    return {
      type: "bulletListItem",
      props: structuredClone(block.props),
      content: structuredClone(block.content),
      ...children,
    };
  }
  if (block.type === "numberedListItem") {
    return {
      type: "numberedListItem",
      props: structuredClone(block.props),
      content: structuredClone(block.content),
      ...children,
    };
  }
  if (block.type === "checkListItem") {
    return {
      type: "checkListItem",
      props: structuredClone(block.props),
      content: structuredClone(block.content),
      ...children,
    };
  }
  if (block.type === "toggleListItem") {
    return {
      type: "toggleListItem",
      props: structuredClone(block.props),
      content: structuredClone(block.content),
      ...children,
    };
  }
  if (block.type === "quote") {
    return {
      type: "quote",
      props: structuredClone(block.props),
      content: structuredClone(block.content),
      ...children,
    };
  }
  return null;
}

function stripBlockIds(block: VeyloBlock): VeyloPartialBlock {
  const listOrQuote = cloneListOrQuoteBlock(block);
  if (listOrQuote) return listOrQuote;
  const children = cloneChildren(block);
  if (block.type === "paragraph") {
    return {
      type: "paragraph",
      props: structuredClone(block.props),
      content: structuredClone(block.content),
      ...children,
    };
  }
  if (block.type === "heading") {
    return {
      type: "heading",
      props: structuredClone(block.props),
      content: structuredClone(block.content),
      ...children,
    };
  }
  if (block.type === "codeBlock") {
    return {
      type: "codeBlock",
      props: structuredClone(block.props),
      content: structuredClone(block.content),
      ...children,
    };
  }
  if (block.type === "table") {
    return {
      type: "table",
      props: structuredClone(block.props),
      content: structuredClone(block.content),
      ...children,
    };
  }
  return {
    type: block.type,
    props: structuredClone(block.props),
    ...children,
  };
}

/** Duplicate the target block (and descendants) immediately below with fresh IDs in one undo step. */
export function duplicateEditorBlock(editor: VeyloEditor, targetBlockId?: string): void {
  const target =
    targetBlockId !== undefined
      ? editor.getBlock(targetBlockId)
      : editor.getTextCursorPosition().block;
  if (!target) return;
  const clone = stripBlockIds(target);
  const [inserted] = editor.insertBlocks([clone], target, "after");
  focusBlockCursor(editor, { id: inserted.id, type: target.type });
  editor.focus();
}

/**
 * Move the target or currently selected block up or down.
 * Intentionally places the cursor at `"end"` for inline blocks after moving, matching
 * `duplicateEditorBlock` and `toggleEditorChecklist` so typing can continue cleanly.
 */
export function moveEditorBlock(
  editor: VeyloEditor,
  direction: "up" | "down",
  targetBlockId?: string,
): void {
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
    default:
      return;
  }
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

/** Remove the target block and move focus back to an adjacent block in the editor. */
export function deleteEditorBlock(editor: VeyloEditor, targetBlockId?: string): void {
  const target =
    targetBlockId !== undefined
      ? editor.getBlock(targetBlockId)
      : editor.getTextCursorPosition().block;
  if (!target) return;
  const fallback =
    editor.getPrevBlock(target) ?? editor.getNextBlock(target) ?? editor.getParentBlock(target);
  editor.removeBlocks([target]);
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
