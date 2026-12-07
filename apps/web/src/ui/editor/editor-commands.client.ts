import {
  editorHasBlockWithType,
  formatKeyboardShortcut,
  getDefaultBlockTypeItems,
  type PartialBlock,
} from "@blocknote/core";
import {
  FilePanelExtension,
  FormattingToolbarExtension,
  SuggestionMenu,
} from "@blocknote/core/extensions";
import type { BlockTypeSelectItem } from "@blocknote/react";
import { createElement } from "react";
import {
  absolutePositionToRelativePosition,
  ProsemirrorBinding,
  relativePositionToAbsolutePosition,
  ySyncPluginKey,
} from "y-prosemirror";
import type { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import {
  BLOCK_TYPE_DEFINITIONS,
  type CommandDefinition,
  type EditorCommandGroup,
  filterEditorBlockCommands,
} from "@/ui/editor/editor-command-catalog";
import { Icon, type IconName } from "@/ui/primitives/icon";

export { filterEditorBlockCommands, type EditorCommandGroup };

export type VeyloEditor = typeof editorSchema.BlockNoteEditor;

export type EditorBlockSpec = PartialBlock;

export type EditorBlockCommand = {
  key: string;
  title: string;
  group: EditorCommandGroup;
  aliases: readonly string[];
  shortcut?: string;
  badge?: string;
  iconName: IconName;
  execute: (editor: VeyloEditor, targetBlockId?: string) => void;
};

type SelectionBookmark = ReturnType<VeyloEditor["prosemirrorState"]["selection"]["getBookmark"]>;

type SavedSelection = {
  bookmark: SelectionBookmark;
  anchor: number;
  head: number;
  blockId: string;
  relativeAnchor: unknown;
  relativeHead: unknown;
};

type PendingInsertState = {
  targetBlockId: string;
  savedSelection: SavedSelection;
};

const pendingInsertTargets = new WeakMap<object, PendingInsertState>();
const catalogByKey = new Map(BLOCK_TYPE_DEFINITIONS.map((def) => [def.key, def]));

function toBlockSpec(def: CommandDefinition): EditorBlockSpec | undefined {
  if (def.kind === "table") {
    return {
      type: "table",
      content: {
        type: "tableContent",
        rows: [{ cells: ["", "", ""] }, { cells: ["", "", ""] }],
      },
    };
  }
  return def.blockSpec;
}

function isEmptyInlineBlock(
  block: ReturnType<VeyloEditor["getTextCursorPosition"]>["block"],
): boolean {
  return Array.isArray(block.content) && block.content.length === 0;
}

function focusNextEditableBlock(editor: VeyloEditor): void {
  let cursor = editor.getTextCursorPosition();
  while (editor.schema.blockSchema[cursor.block.type].content === "none") {
    if (cursor.nextBlock) {
      editor.setTextCursorPosition(cursor.nextBlock, "end");
      cursor = editor.getTextCursorPosition();
      continue;
    }
    const last = editor.document[editor.document.length - 1];
    const [trailing] = editor.insertBlocks([{ type: "paragraph" }], last, "after");
    editor.setTextCursorPosition(trailing, "end");
    return;
  }
}

function openInsertedFilePanel(editor: VeyloEditor, insertedId: string): void {
  const blockId =
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(insertedId)
      : insertedId;
  const blockElement = editor.domElement?.querySelector(`[data-id="${blockId}"]`);
  if (blockElement instanceof HTMLElement) {
    blockElement.scrollIntoView({ block: "nearest" });
  }
  editor.getExtension(FilePanelExtension)?.showMenu(insertedId);
  editor.getExtension(FormattingToolbarExtension)?.store.setState(false);
}

/** Commit a block insertion/conversion without leaving speculative mutations on cancel. */
export function commitEditorBlockInsert(
  editor: VeyloEditor,
  blockSpec: EditorBlockSpec,
  options?: { targetBlockId?: string; openFilePanel?: boolean },
): void {
  const resolved = options?.targetBlockId ? editor.getBlock(options.targetBlockId) : undefined;
  const target = resolved ?? editor.getTextCursorPosition().block;
  const replaceTarget = isEmptyInlineBlock(target);
  if (blockSpec.type === "divider") {
    editor.transact(() => {
      const next = replaceTarget
        ? [editor.updateBlock(target, blockSpec)]
        : editor.insertBlocks([blockSpec], target, "after");
      editor.setTextCursorPosition(next[0]);
      focusNextEditableBlock(editor);
    });
    return;
  }
  const inserted = replaceTarget
    ? editor.updateBlock(target, blockSpec)
    : editor.insertBlocks([blockSpec], target, "after")[0];
  editor.setTextCursorPosition(inserted);
  focusNextEditableBlock(editor);
  if (options?.openFilePanel) {
    openInsertedFilePanel(editor, inserted.id);
  }
}

function selectTargetBlockForMenu(editor: VeyloEditor, targetBlockId: string): boolean {
  const target = editor.getBlock(targetBlockId);
  if (!target) return false;
  if (target.type === "codeBlock") {
    const fallback = editor.getPrevBlock(target) ?? editor.getNextBlock(target);
    if (fallback) editor.setTextCursorPosition(fallback, "end");
    return Boolean(fallback);
  }
  editor.setTextCursorPosition(target, "end");
  return true;
}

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

function captureSelectionSnapshot(editor: VeyloEditor): SavedSelection {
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

function restoreSelectionSnapshot(editor: VeyloEditor, saved: SavedSelection): void {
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

/** Open the block insert menu without mutating document content or Yjs history. */
export function openEditorInsertMenu(editor: VeyloEditor, targetBlockId?: string): void {
  const currentBlock = editor.getTextCursorPosition().block;
  const target = (targetBlockId ? editor.getBlock(targetBlockId) : undefined) ?? currentBlock;
  const { selection } = editor.prosemirrorState;
  const inCodeBlock = selection.$from.parent.type.spec.code === true;
  const savedSelection = captureSelectionSnapshot(editor);
  const needsSelectionMove =
    target.id !== currentBlock.id ||
    inCodeBlock ||
    !Array.isArray(target.content) ||
    !selection.empty;
  if (needsSelectionMove && !selectTargetBlockForMenu(editor, target.id)) {
    return;
  }
  pendingInsertTargets.set(editor, { targetBlockId: target.id, savedSelection });
  editor.getExtension(SuggestionMenu)?.openSuggestionMenu("/");
}

/** Restore pre-open selection on dismiss/cancel without modifying document text. */
export function cancelEditorInsertMenu(editor: VeyloEditor): void {
  const pending = pendingInsertTargets.get(editor);
  pendingInsertTargets.delete(editor);
  if (pending) restoreSelectionSnapshot(editor, pending.savedSelection);
}

/** Consume the target block ID stored when opening the insert menu via `+` button. */
export function consumePendingInsertTarget(editor: VeyloEditor): string | undefined {
  const pending = pendingInsertTargets.get(editor);
  pendingInsertTargets.delete(editor);
  return pending?.targetBlockId;
}

/** Build the canonical list of block insertion commands for Slash Menu and mobile `+`. */
export function getEditorBlockCommands(editor: VeyloEditor): EditorBlockCommand[] {
  const ctrlLabel = editor.dictionary.generic.ctrl_shortcut;
  return BLOCK_TYPE_DEFINITIONS.map((def) => ({
    key: def.key,
    title: def.title,
    group: def.group,
    aliases: def.aliases,
    shortcut: def.shortcut,
    badge: def.shortcut ? formatKeyboardShortcut(def.shortcut, ctrlLabel) : undefined,
    iconName: def.iconName,
    execute: (activeEditor, targetBlockId) => {
      if (def.kind === "emoji") {
        activeEditor.getExtension(SuggestionMenu)?.openSuggestionMenu(":", {
          deleteTriggerCharacter: true,
          ignoreQueryLength: true,
        });
        return;
      }
      const blockSpec = toBlockSpec(def);
      if (!blockSpec) return;
      commitEditorBlockInsert(activeEditor, blockSpec, {
        targetBlockId,
        openFilePanel: def.openFilePanel,
      });
    },
  }));
}

function makeBlockTypeIcon(iconName: IconName) {
  return function BlockTypeIcon(props: { size?: string | number }) {
    return createElement(Icon, {
      name: iconName,
      size: typeof props.size === "number" ? props.size : 16,
    });
  };
}

function toPropTypeMap(
  props: Record<string, boolean | number | string> | undefined,
): Record<string, "boolean" | "number" | "string"> {
  const result: Record<string, "boolean" | "number" | "string"> = {};
  if (!props) return result;
  for (const [key, value] of Object.entries(props)) {
    if (typeof value === "boolean") result[key] = "boolean";
    else if (typeof value === "number") result[key] = "number";
    else result[key] = "string";
  }
  return result;
}

/** Build unified BlockTypeSelect items for FormattingToolbar using Veylo labels and icons. */
export function getEditorBlockTypeSelectItems(editor: VeyloEditor): BlockTypeSelectItem[] {
  return getDefaultBlockTypeItems(editor)
    .filter((item) => editorHasBlockWithType(editor, item.type, toPropTypeMap(item.props)))
    .map((item) => {
      const def = catalogByKey.get(item.key);
      return {
        name: def?.title ?? editor.dictionary.slash_menu[item.key].title,
        type: item.type,
        props: item.props,
        icon: makeBlockTypeIcon(def?.iconName ?? "text"),
      };
    });
}
