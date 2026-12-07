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
import type { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import {
  BLOCK_TYPE_DEFINITIONS,
  type CommandDefinition,
  type EditorCommandGroup,
  filterEditorBlockCommands,
} from "@/ui/editor/editor-command-catalog";
import {
  captureSelectionSnapshot,
  restoreSelectionSnapshot,
  type SavedSelection,
} from "@/ui/editor/editor-selection-restore.client";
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

type PendingInsertState = {
  targetBlockId: string;
  savedSelection: SavedSelection;
  suppressRestore: boolean;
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

type VeyloBlock = VeyloEditor["document"][number];

function flattenBlocks(blocks: readonly VeyloBlock[]): VeyloBlock[] {
  const result: VeyloBlock[] = [];
  for (const block of blocks) {
    result.push(block);
    if (block.children.length > 0) result.push(...flattenBlocks(block.children));
  }
  return result;
}

function findNearestBlock(
  flat: readonly VeyloBlock[],
  targetIndex: number,
  predicate: (block: VeyloBlock) => boolean,
): VeyloBlock | undefined {
  for (let delta = 1; delta < flat.length; delta += 1) {
    const prevIdx = targetIndex - delta;
    if (prevIdx >= 0 && predicate(flat[prevIdx])) return flat[prevIdx];
    const nextIdx = targetIndex + delta;
    if (nextIdx < flat.length && predicate(flat[nextIdx])) return flat[nextIdx];
  }
  return undefined;
}

function findNonCodeAnchorBlock(editor: VeyloEditor, targetId: string): VeyloBlock | undefined {
  const flat = flattenBlocks(editor.document);
  const index = flat.findIndex((block) => block.id === targetId);
  if (index < 0) return undefined;
  return (
    findNearestBlock(flat, index, (b) => b.type !== "codeBlock" && Array.isArray(b.content)) ??
    findNearestBlock(flat, index, (b) => b.type !== "codeBlock")
  );
}

function selectTargetBlockForMenu(editor: VeyloEditor, targetBlockId: string): boolean {
  const target = editor.getBlock(targetBlockId);
  if (!target) return false;
  if (target.type === "codeBlock") {
    const anchor = findNonCodeAnchorBlock(editor, target.id);
    if (!anchor) return false;
    editor.setTextCursorPosition(anchor, "end");
    return true;
  }
  editor.setTextCursorPosition(target, "end");
  return true;
}

function shouldRestoreOnClose(editor: VeyloEditor, pending: PendingInsertState): boolean {
  if (pending.suppressRestore) return false;
  const dom = editor.domElement;
  if (!dom) return true;
  const active = dom.ownerDocument.activeElement;
  return active === null || active === dom.ownerDocument.body || dom.contains(active);
}

/** Open the block insert menu without mutating document content or Yjs history. */
export function openEditorInsertMenu(editor: VeyloEditor, targetBlockId?: string): void {
  const suggestionMenu = editor.getExtension(SuggestionMenu);
  if (!suggestionMenu) return;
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
  if (needsSelectionMove && !selectTargetBlockForMenu(editor, target.id)) return;
  pendingInsertTargets.set(editor, {
    targetBlockId: target.id,
    savedSelection,
    suppressRestore: false,
  });
  suggestionMenu.openSuggestionMenu("/");
  if (!suggestionMenu.shown()) {
    pendingInsertTargets.delete(editor);
    restoreSelectionSnapshot(editor, savedSelection);
  }
}

/** Mark pending insert state to keep user's new selection instead of restoring old selection. */
export function suppressInsertMenuRestore(editor: VeyloEditor): void {
  const pending = pendingInsertTargets.get(editor);
  if (pending) pending.suppressRestore = true;
}

/** Restore pre-open selection on explicit cancel without modifying document text. */
export function cancelEditorInsertMenu(editor: VeyloEditor): void {
  const pending = pendingInsertTargets.get(editor);
  pendingInsertTargets.delete(editor);
  if (pending && shouldRestoreOnClose(editor, pending)) {
    restoreSelectionSnapshot(editor, pending.savedSelection);
  }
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
