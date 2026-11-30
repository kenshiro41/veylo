import { createExtension } from "@blocknote/core";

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
