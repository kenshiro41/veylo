import { createExtension } from "@blocknote/core";
import { YUndoExtension } from "@blocknote/core/yjs";
import { yUndoPluginKey } from "y-prosemirror";
import type * as Y from "yjs";
import { isVeyloBlock, stripBlockIds } from "@/ui/editor/editor-block-clone";

export const restoreYUndoOnRemount = createExtension(({ editor }) => {
  let history:
    | {
        undoStack: Y.UndoManager["undoStack"];
        redoStack: Y.UndoManager["redoStack"];
      }
    | undefined;

  return {
    key: "restoreYUndoOnRemount",
    mount() {
      // y-prosemirror destroys UndoManager on view unmount while Tiptap reuses plugin state across remounts.
      if (history && editor.getExtension("yUndo")) {
        const previous = history;
        history = undefined;
        editor.replaceExtension("yUndo", YUndoExtension(), {
          resetPluginStateFor: [yUndoPluginKey],
        });
        const restored = yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager;
        if (restored) {
          restored.undoStack = previous.undoStack;
          restored.redoStack = previous.redoStack;
        }
      }
      return () => {
        const current = yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager;
        history = current
          ? { undoStack: current.undoStack, redoStack: current.redoStack }
          : undefined;
      };
    },
  };
})();

export const keepColorsOnEnter = createExtension({
  key: "keepColorsOnEnter",
  keyboardShortcuts: {
    Enter: ({ editor: candidateEditor }) => {
      const previous = candidateEditor.getTextCursorPosition().block;
      const { storedMarks, selection } = candidateEditor.prosemirrorState;
      const colors = (storedMarks ?? selection.$to.marks()).filter(
        ({ type }) => type.name === "textColor" || type.name === "backgroundColor",
      ); // Restore colors after BlockNote's standard Enter handler splits the block.
      queueMicrotask(() => {
        const current = candidateEditor.getTextCursorPosition().block;
        if (current.id === previous.id || !Array.isArray(current.content)) return;
        candidateEditor.transact((tr) => {
          if (
            typeof previous.props.textColor === "string" &&
            "textColor" in current.props &&
            typeof previous.props.backgroundColor === "string" &&
            "backgroundColor" in current.props &&
            (previous.props.textColor !== current.props.textColor ||
              previous.props.backgroundColor !== current.props.backgroundColor)
          ) {
            candidateEditor.updateBlock(current, {
              props: {
                textColor: previous.props.textColor,
                backgroundColor: previous.props.backgroundColor,
              },
            });
          }
          tr.removeStoredMark(tr.doc.type.schema.marks.textColor);
          tr.removeStoredMark(tr.doc.type.schema.marks.backgroundColor);
          for (const color of colors) tr.addStoredMark(color);
        });
      });
      return false;
    },
  },
});

function hasOpenEditorPopup(): boolean {
  return Boolean(
    document.querySelector(
      '.bn-suggestion-menu, [role="listbox"]:not([hidden]), [role="menu"]:not([hidden])',
    ),
  );
}

type BlockTreeNode = {
  id: string;
  children: readonly BlockTreeNode[];
};

function collectDescendantIds(block: BlockTreeNode, out: Set<string>) {
  for (const child of block.children) {
    out.add(child.id);
    collectDescendantIds(child, out);
  }
}

function selectTopLevelBlocks<T extends BlockTreeNode>(
  selected: readonly T[] | undefined,
  fallback: T,
): T[] {
  if (!selected || selected.length <= 1) return [fallback];
  const covered = new Set<string>();
  const topLevel: T[] = [];
  for (const block of selected) {
    if (covered.has(block.id)) continue;
    topLevel.push(block);
    collectDescendantIds(block, covered);
  }
  return topLevel.length > 0 ? topLevel : [fallback];
}

function focusPageTitleAtEnd(domElement: HTMLElement | undefined): boolean {
  const scope = domElement?.closest('[data-testid="document"]') ?? document;
  const titleEl = scope.querySelector<HTMLTextAreaElement | HTMLInputElement>(
    "[data-editor-title]",
  );
  if (!titleEl) return false;
  titleEl.focus();
  const end = titleEl.value.length;
  titleEl.setSelectionRange(end, end);
  return true;
}

function deleteShortcutBlocks(editor: {
  isEditable: boolean;
  prosemirrorView: { composing: boolean };
  getSelection: () => { blocks: BlockTreeNode[] } | undefined;
  getTextCursorPosition: () => { block: BlockTreeNode };
  getPrevBlock: (block: BlockTreeNode) => BlockTreeNode | undefined;
  getNextBlock: (block: BlockTreeNode) => BlockTreeNode | undefined;
  getParentBlock: (block: BlockTreeNode) => BlockTreeNode | undefined;
  removeBlocks: (blocks: BlockTreeNode[]) => void;
  getBlock: (id: string) => BlockTreeNode | undefined;
  setTextCursorPosition: (id: string, placement?: "start" | "end") => void;
  focus: () => void;
}): boolean {
  if (!editor.isEditable || editor.prosemirrorView.composing) return false;
  const targets = selectTopLevelBlocks(
    editor.getSelection()?.blocks,
    editor.getTextCursorPosition().block,
  );
  const first = targets.at(0);
  const last = targets.at(-1);
  if (!first || !last) return false;
  const fallback =
    editor.getPrevBlock(first) ?? editor.getNextBlock(last) ?? editor.getParentBlock(first);
  editor.removeBlocks(targets);
  if (fallback && editor.getBlock(fallback.id)) {
    editor.setTextCursorPosition(fallback.id, "end");
  }
  editor.focus();
  return true;
}

/**
 * Desktop keyboard shortcuts that do not conflict with Quick Open (Mod+K),
 * In-Page Find (Mod+F), Find & Replace (Ctrl+H / Cmd+Option+F), or OS shortcuts.
 */
export const desktopEditingExtension = createExtension({
  key: "desktopEditing",
  keyboardShortcuts: {
    "Mod-d": ({ editor }) => {
      if (!editor.isEditable || editor.prosemirrorView.composing) return false;
      const targets = selectTopLevelBlocks(
        editor.getSelection()?.blocks,
        editor.getTextCursorPosition().block,
      );
      const anchor = targets.at(-1);
      if (!anchor) return false;
      const clones = targets.filter(isVeyloBlock).map(stripBlockIds);
      if (clones.length === 0) return false;
      const inserted = editor.insertBlocks(clones, anchor, "after");
      const lastInserted = inserted.at(-1);
      if (lastInserted) editor.setTextCursorPosition(lastInserted.id, "end");
      editor.focus();
      return true;
    },
    "Mod-Shift-Backspace": ({ editor }) => deleteShortcutBlocks(editor),
    "Mod-Shift-Delete": ({ editor }) => deleteShortcutBlocks(editor),
    ArrowUp: ({ editor }) => {
      if (editor.prosemirrorView.composing || hasOpenEditorPopup()) return false;
      const firstBlock = editor.document.at(0);
      if (!firstBlock || firstBlock.type === "table") return false;
      if (editor.getTextCursorPosition().block.id !== firstBlock.id) return false;
      const { selection } = editor.prosemirrorState;
      if (!selection.empty) return false;
      if (selection.$from.parent.isTextblock && selection.$from.parentOffset !== 0) return false;
      return focusPageTitleAtEnd(editor.domElement);
    },
  },
});
