import { BlockNoteEditor } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import * as Y from "yjs";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import { keepColorsOnEnter, restoreYUndoOnRemount } from "@/ui/editor/editor-extensions.client";

function createTestEditor(target: Y.Doc) {
  return BlockNoteEditor.create(
    withCollaboration({
      collaboration: {
        fragment: target.getXmlFragment("body"),
        user: { name: "この端末", color: "#2563eb" },
      },
      schema: editorSchema,
      extensions: [keepColorsOnEnter, restoreYUndoOnRemount],
    }),
  );
}

let container: HTMLDivElement;
let doc: Y.Doc;
let editor: ReturnType<typeof createTestEditor> | undefined;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  doc = new Y.Doc();
});

afterEach(() => {
  editor?.unmount();
  editor = undefined;
  container.remove();
  doc.destroy();
});

function blockText(candidate: NonNullable<typeof editor>): string {
  return candidate.document
    .map((block) =>
      Array.isArray(block.content)
        ? block.content.map((part) => ("text" in part ? part.text : "")).join("")
        : "",
    )
    .join("\n");
}

it("restores YUndoManager across remounts and preserves existing undo/redo history", () => {
  editor = createTestEditor(doc);

  // First mount -> unmount -> remount simulates React StrictMode double-mount.
  editor.mount(container);
  editor.unmount();
  editor.mount(container);

  const view = editor.prosemirrorView;
  view.dispatch(view.state.tr.insertText("undo-probe"));
  expect(blockText(editor)).toContain("undo-probe");

  expect(editor.undo()).toBe(true);
  expect(blockText(editor)).not.toContain("undo-probe");

  expect(editor.redo()).toBe(true);
  expect(blockText(editor)).toContain("undo-probe");

  // Second unmount -> remount (e.g. readOnly / editable toggle) preserves existing undo history.
  editor.unmount();
  editor.mount(container);

  expect(editor.undo()).toBe(true);
  expect(blockText(editor)).not.toContain("undo-probe");

  expect(editor.redo()).toBe(true);
  expect(blockText(editor)).toContain("undo-probe");
});
