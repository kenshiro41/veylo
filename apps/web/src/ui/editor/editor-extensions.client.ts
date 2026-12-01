import { createExtension } from "@blocknote/core";
import { YUndoExtension } from "@blocknote/core/yjs";
import { yUndoPluginKey } from "y-prosemirror";
import type * as Y from "yjs";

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
