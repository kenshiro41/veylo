import { BlockNoteEditor } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import * as Y from "yjs";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import {
  desktopEditingExtension,
  keepColorsOnEnter,
  restoreYUndoOnRemount,
} from "@/ui/editor/editor-extensions.client";

function createTestEditor(target: Y.Doc) {
  return BlockNoteEditor.create(
    withCollaboration({
      collaboration: {
        fragment: target.getXmlFragment("body"),
        user: { name: "この端末", color: "#2563eb" },
      },
      schema: editorSchema,
      extensions: [keepColorsOnEnter, restoreYUndoOnRemount, desktopEditingExtension],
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

function requireEditorDom(candidate: NonNullable<typeof editor>): HTMLElement {
  const dom = candidate.domElement;
  if (!dom) throw new Error("Editor domElement not mounted");
  return dom;
}

function pressKey(
  target: HTMLElement,
  key: string,
  mods: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean } = {},
) {
  target.dispatchEvent(
    new KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
      ...mods,
    }),
  );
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

it("preserves block and inline colors across Enter split via keepColorsOnEnter", async () => {
  editor = createTestEditor(doc);
  editor.mount(container);

  const first = editor.document[0];
  editor.updateBlock(first, {
    type: "paragraph",
    props: { textColor: "red", backgroundColor: "yellow" },
    content: [{ type: "text", text: "colored line", styles: { textColor: "blue" } }],
  });
  editor.setTextCursorPosition(first.id, "end");

  pressKey(requireEditorDom(editor), "Enter");

  await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
  expect(editor.document.length).toBeGreaterThanOrEqual(2);
  const next = editor.document[1];
  expect(next.props).toMatchObject({ textColor: "red", backgroundColor: "yellow" });
});

it("duplicates and deletes single and multi-block selections with desktop shortcuts", () => {
  editor = createTestEditor(doc);
  editor.mount(container);

  const first = editor.document[0];
  editor.updateBlock(first, {
    type: "paragraph",
    content: "alpha",
    children: [{ type: "paragraph", content: "nested" }],
  });
  const second = editor.insertBlocks([{ type: "paragraph", content: "beta" }], first, "after")[0];
  editor.setSelection(first.id, second.id);

  const editorDom = requireEditorDom(editor);
  // Mod-d duplicates top-level selected blocks (deduplicating nested descendants)
  pressKey(editorDom, "d", { ctrlKey: true });
  expect(editor.document).toHaveLength(4);

  // Mod-Shift-Backspace deletes current block and moves cursor to fallback
  pressKey(editorDom, "Backspace", { ctrlKey: true, shiftKey: true });
  expect(editor.document).toHaveLength(3);

  // Mod-Shift-Delete deletes second block
  editor.setTextCursorPosition(second.id, "end");
  pressKey(editorDom, "Delete", { ctrlKey: true, shiftKey: true });
  expect(editor.document).toHaveLength(2);

  // When read-only, shortcuts do nothing
  editor.isEditable = false;
  pressKey(editorDom, "d", { ctrlKey: true });
  pressKey(editorDom, "Backspace", { ctrlKey: true, shiftKey: true });
  expect(editor.document).toHaveLength(2);
});

it("focuses page title at end on ArrowUp at start of first block unless a popup is open or cursor is not at start", () => {
  const wrapper = document.createElement("div");
  wrapper.dataset.testid = "document";
  const title = document.createElement("input");
  title.setAttribute("data-editor-title", "");
  title.value = "My Page";
  wrapper.append(title, container);
  document.body.append(wrapper);

  editor = createTestEditor(doc);
  editor.mount(container);

  const first = editor.document[0];
  editor.updateBlock(first, { type: "paragraph", content: "hello" });
  const editorDom = requireEditorDom(editor);

  // Cursor at end (parentOffset !== 0) -> ArrowUp does not focus title
  editor.setTextCursorPosition(first.id, "end");
  pressKey(editorDom, "ArrowUp");
  expect(document.activeElement).not.toBe(title);

  // Popup open -> ArrowUp does not focus title
  const popup = document.createElement("div");
  popup.className = "bn-suggestion-menu";
  document.body.append(popup);
  editor.setTextCursorPosition(first.id, "start");
  pressKey(editorDom, "ArrowUp");
  expect(document.activeElement).not.toBe(title);
  popup.remove();

  // Cursor at start of first block with no popup -> ArrowUp focuses title at end
  editor.setTextCursorPosition(first.id, "start");
  pressKey(editorDom, "ArrowUp");
  expect(document.activeElement).toBe(title);
  expect(title.selectionStart).toBe(title.value.length);
  expect(title.selectionEnd).toBe(title.value.length);

  wrapper.remove();
});
