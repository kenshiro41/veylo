import {
  editorHasBlockWithType,
  formatKeyboardShortcut,
  getDefaultBlockTypeItems,
} from "@blocknote/core";
import {
  FilePanelExtension,
  FormattingToolbarExtension,
  SuggestionMenu,
} from "@blocknote/core/extensions";
import type { BlockTypeSelectItem } from "@blocknote/react";
import { createElement } from "react";
import { createPageMentionInlineContent } from "@/application/pages/editor-page-mention.client";
import type { editorSchema } from "@/application/pages/editor-schema.client";
import type { VeyloPartialBlock } from "@/ui/editor/editor-block-clone";
import { BLOCK_TYPE_DEFINITIONS, type CommandDefinition } from "@/ui/editor/editor-command-catalog";
import {
  type EditorCommandGroup,
  filterEditorBlockCommands,
} from "@/ui/editor/editor-command-filter";
import { Icon, type IconName } from "@/ui/primitives/icon";

export { filterEditorBlockCommands, type EditorCommandGroup };

export type VeyloEditor = typeof editorSchema.BlockNoteEditor;

export type EditorBlockSpec = VeyloPartialBlock;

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

export type EditorInsertMenuState =
  | { kind: "closed" }
  | { kind: "commands"; targetBlockId: string; returnFocusTo?: HTMLElement | null }
  | {
      kind: "emoji";
      targetBlockId: string;
      mode: "after" | "inline";
      returnFocusTo?: HTMLElement | null;
    }
  | {
      kind: "page";
      targetBlockId: string;
      mode: "after" | "inline";
      returnFocusTo?: HTMLElement | null;
    };

type InsertMenuStore = {
  state: EditorInsertMenuState;
  listeners: Set<() => void>;
};

const CLOSED_INSERT_STATE: EditorInsertMenuState = { kind: "closed" };
const insertMenuStores = new WeakMap<object, InsertMenuStore>();
const catalogByKey = new Map(BLOCK_TYPE_DEFINITIONS.map((def) => [def.key, def]));

function getInsertMenuStore(editor: VeyloEditor): InsertMenuStore {
  let store = insertMenuStores.get(editor);
  if (!store) {
    store = { state: CLOSED_INSERT_STATE, listeners: new Set() };
    insertMenuStores.set(editor, store);
  }
  return store;
}

function setInsertMenuState(editor: VeyloEditor, next: EditorInsertMenuState): void {
  const store = getInsertMenuStore(editor);
  store.state = next;
  for (const listener of store.listeners) listener();
}

/** Subscribe to external `+` insert/emoji menu state changes for the given editor. */
export function subscribeEditorInsertMenu(editor: VeyloEditor, listener: () => void): () => void {
  const store = getInsertMenuStore(editor);
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

/** Read current external `+` insert/emoji menu state. */
export function getEditorInsertMenuState(editor: VeyloEditor): EditorInsertMenuState {
  return getInsertMenuStore(editor).state;
}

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
  const explicitTargetId = options?.targetBlockId;
  const target =
    explicitTargetId !== undefined
      ? editor.getBlock(explicitTargetId)
      : editor.getTextCursorPosition().block;
  if (!target) return;
  const replaceTarget = isEmptyInlineBlock(target);
  if (blockSpec.type === "divider" || blockSpec.type === "tableOfContents") {
    editor.transact(() => {
      const next = replaceTarget
        ? [editor.updateBlock(target, blockSpec)]
        : editor.insertBlocks([blockSpec], target, "after");
      editor.setTextCursorPosition(next[0]);
      focusNextEditableBlock(editor);
    });
    editor.focus();
    return;
  }
  const inserted = replaceTarget
    ? editor.updateBlock(target, blockSpec)
    : editor.insertBlocks([blockSpec], target, "after")[0];
  editor.setTextCursorPosition(inserted);
  focusNextEditableBlock(editor);
  if (options?.openFilePanel) {
    openInsertedFilePanel(editor, inserted.id);
  } else {
    editor.focus();
  }
}

/** Open the block insert menu for targetBlockId without mutating content, selection, or Yjs history. */
export function openEditorInsertMenu(
  editor: VeyloEditor,
  targetBlockId?: string,
  returnFocusTo?: HTMLElement | null,
): void {
  const target =
    targetBlockId !== undefined
      ? editor.getBlock(targetBlockId)
      : editor.getTextCursorPosition().block;
  if (!target) return;
  editor.getExtension(SuggestionMenu)?.closeMenu();
  setInsertMenuState(editor, {
    kind: "commands",
    targetBlockId: target.id,
    ...(returnFocusTo ? { returnFocusTo } : {}),
  });
}

/** Open the emoji picker bound explicitly to targetBlockId without inserting ':' into the doc. */
function openEditorEmojiPicker(
  editor: VeyloEditor,
  targetBlockId: string,
  mode: "after" | "inline",
): void {
  if (!editor.getBlock(targetBlockId)) return;
  const current = getInsertMenuStore(editor).state;
  const returnFocusTo = current.kind !== "closed" ? current.returnFocusTo : undefined;
  setInsertMenuState(editor, {
    kind: "emoji",
    targetBlockId,
    mode,
    ...(returnFocusTo ? { returnFocusTo } : {}),
  });
}

/** Open the page picker bound explicitly to targetBlockId without mutating the doc on open. */
function openEditorPagePicker(
  editor: VeyloEditor,
  targetBlockId: string,
  mode: "after" | "inline",
): void {
  if (!editor.getBlock(targetBlockId)) return;
  editor.getExtension(SuggestionMenu)?.closeMenu();
  const current = getInsertMenuStore(editor).state;
  const returnFocusTo = current.kind !== "closed" ? current.returnFocusTo : undefined;
  setInsertMenuState(editor, {
    kind: "page",
    targetBlockId,
    mode,
    ...(returnFocusTo ? { returnFocusTo } : {}),
  });
}

/** Close the external insert/emoji/page menu without mutating document content or selection. */
export function closeEditorInsertMenu(editor: VeyloEditor): void {
  const store = getInsertMenuStore(editor);
  if (store.state.kind === "closed") return;
  setInsertMenuState(editor, CLOSED_INSERT_STATE);
}

function acceptsInlineAtoms(
  editor: VeyloEditor,
  blockType: keyof VeyloEditor["schema"]["blockSchema"],
): boolean {
  return editor.schema.blockSchema[blockType].content === "inline" && blockType !== "codeBlock";
}

/** Insert chosen page mention inline at cursor or as a paragraph after targetBlockId. */
export function commitEditorPageMentionInsert(
  editor: VeyloEditor,
  page: { id: string; title: string; icon?: string },
  targetBlockId: string,
  mode: "after" | "inline",
): void {
  const target = editor.getBlock(targetBlockId);
  if (!target) return;
  const mention = createPageMentionInlineContent(page);
  if (mode === "inline") {
    if (editor.getTextCursorPosition().block.id !== target.id) return;
    if (acceptsInlineAtoms(editor, target.type)) {
      editor.insertInlineContent([mention, " "]);
      editor.focus();
      return;
    }
  }
  if (mode === "after" && acceptsInlineAtoms(editor, target.type) && isEmptyInlineBlock(target)) {
    editor.updateBlock(target, { content: [mention, " "] });
    editor.setTextCursorPosition(target, "end");
    editor.focus();
    return;
  }
  const [inserted] = editor.insertBlocks(
    [{ type: "paragraph", content: [mention, " "] }],
    target,
    "after",
  );
  editor.setTextCursorPosition(inserted, "end");
  editor.focus();
}

/** Insert chosen emoji inline at cursor or as a paragraph after targetBlockId. */
export function commitEditorEmojiInsert(
  editor: VeyloEditor,
  emoji: string,
  targetBlockId: string,
  mode: "after" | "inline",
): void {
  const target = editor.getBlock(targetBlockId);
  if (!target) return;
  if (mode === "inline") {
    if (editor.getTextCursorPosition().block.id !== target.id) return;
    editor.insertInlineContent(emoji);
    editor.focus();
    return;
  }
  if (isEmptyInlineBlock(target)) {
    editor.updateBlock(target, { content: emoji });
    editor.setTextCursorPosition(target, "end");
    editor.focus();
    return;
  }
  const [inserted] = editor.insertBlocks([{ type: "paragraph", content: emoji }], target, "after");
  editor.setTextCursorPosition(inserted, "end");
  editor.focus();
}

/** Build the canonical list of block insertion commands for Slash Menu and mobile/side `+`. */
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
        if (targetBlockId) {
          openEditorEmojiPicker(activeEditor, targetBlockId, "after");
        } else {
          openEditorEmojiPicker(
            activeEditor,
            activeEditor.getTextCursorPosition().block.id,
            "inline",
          );
        }
        return;
      }
      if (def.kind === "page_link") {
        if (targetBlockId) {
          openEditorPagePicker(activeEditor, targetBlockId, "after");
        } else {
          openEditorPagePicker(
            activeEditor,
            activeEditor.getTextCursorPosition().block.id,
            "inline",
          );
        }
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
  const defaults: BlockTypeSelectItem[] = getDefaultBlockTypeItems(editor)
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
  if (editorHasBlockWithType(editor, "callout")) {
    const def = catalogByKey.get("callout");
    defaults.push({
      name: def?.title ?? "コールアウト",
      type: "callout",
      props: { variant: "info" },
      icon: makeBlockTypeIcon(def?.iconName ?? "info"),
    });
  }
  return defaults;
}
