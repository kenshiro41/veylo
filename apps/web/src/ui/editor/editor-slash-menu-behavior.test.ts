import { BlockNoteEditor } from "@blocknote/core";
import { ja } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import { BlockNoteViewRaw, ComponentsContext } from "@blocknote/react";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { yUndoPluginKey } from "y-prosemirror";
import * as Y from "yjs";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import {
  closeEditorInsertMenu,
  openEditorInsertMenu,
  type VeyloEditor,
} from "@/ui/editor/editor-commands.client";
import { editorComponents } from "@/ui/editor/editor-components.client";
import { EditorInsertMenuController } from "@/ui/editor/editor-insert-menu.client";
import { EditorSlashMenuController } from "@/ui/editor/editor-slash-menu.client";
import css from "@/styles.css?inline";
import styles from "@/ui/editor/editor.module.css";

let root: Root;
let container: HTMLDivElement;
let styleSheet: HTMLStyleElement;

function createCollaborativeEditor(doc: Y.Doc): VeyloEditor {
  return BlockNoteEditor.create(
    withCollaboration({
      collaboration: {
        fragment: doc.getXmlFragment("body"),
        user: { name: "テスト", color: "#2563eb" },
      },
      schema: editorSchema,
      dictionary: ja,
    }),
  );
}

function mountEditor(editor: VeyloEditor) {
  flushSync(() => {
    root.render(
      createElement(
        ComponentsContext.Provider,
        { value: editorComponents },
        createElement(
          BlockNoteViewRaw<
            typeof editorSchema.blockSchema,
            typeof editorSchema.inlineContentSchema,
            typeof editorSchema.styleSchema
          >,
          {
            className: `veylo-editor ${styles.root}`,
            editor,
            theme: "light",
            sideMenu: false,
            formattingToolbar: false,
            slashMenu: false,
            linkToolbar: false,
            filePanel: false,
            tableHandles: false,
            emojiPicker: false,
          },
          createElement(EditorSlashMenuController),
          createElement(EditorInsertMenuController),
        ),
      ),
    );
  });
}

function setSelectionOffset(
  editor: VeyloEditor,
  blockIndex: number,
  anchorOffset: number,
  headOffset = anchorOffset,
) {
  let seen = -1;
  let contentStart = -1;
  editor.prosemirrorState.doc.descendants((node, pos) => {
    if (node.type.name === "blockContainer") seen += 1;
    if (seen === blockIndex && contentStart === -1 && node.isTextblock) {
      contentStart = pos + 1;
      return false;
    }
    return contentStart === -1;
  });
  if (contentStart < 0) throw new Error(`Missing block ${blockIndex}`);
  const fromPos = contentStart + anchorOffset;
  const toPos = contentStart + headOffset;
  const view = editor.prosemirrorView;
  const startDom = view.domAtPos(fromPos);
  const endDom = view.domAtPos(toPos);
  const domSel = window.getSelection();
  if (!domSel) throw new Error("Missing DOM selection");
  editor.focus();
  domSel.setBaseAndExtent(startDom.node, startDom.offset, endDom.node, endDom.offset);
  document.dispatchEvent(new Event("selectionchange"));
}

function openWithQuery(editor: VeyloEditor, query: string) {
  editor.focus();
  const view = editor.prosemirrorView;
  const from = view.state.selection.from;
  view.someProp("handleTextInput", (fn) =>
    fn(view, from, from, "/", () => view.state.tr.insertText("/")),
  );
  if (query) {
    editor.transact((tr) => tr.insertText(query));
  }
}

async function waitForMenu() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
}

beforeEach(() => {
  styleSheet = document.createElement("style");
  styleSheet.textContent = css;
  document.head.appendChild(styleSheet);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  styleSheet.remove();
  vi.restoreAllMocks();
});

describe("literal slash preservation and menu execution", () => {
  it("preserves literal '/' paragraph content when inserting via + menu, while empty '/' trigger replaces in place", async () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    mountEditor(editor);
    const literalSlash = editor.document[0];
    editor.updateBlock(literalSlash, { content: "/" });
    const emptyBlock = editor.insertBlocks([{ type: "paragraph" }], literalSlash, "after")[0];
    await waitForMenu();

    // 1. Plus-menu on literal "/" block inserts after instead of overwriting "/"
    editor.setTextCursorPosition(literalSlash, "end");
    flushSync(() => openEditorInsertMenu(editor, literalSlash.id));
    await waitForMenu();
    const dividerOption = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent.includes("区切り線"),
    );
    assert(dividerOption instanceof HTMLElement, "Missing divider option");
    flushSync(() => dividerOption.click());
    await waitForMenu();

    expect(editor.document[0]?.content).toStrictEqual([{ type: "text", text: "/", styles: {} }]);
    expect(editor.document[1]?.type).toBe("divider");

    // 2. Typing "/" into an empty block converts that empty block in place
    editor.setTextCursorPosition(emptyBlock, "end");
    flushSync(() => openWithQuery(editor, ""));
    await waitForMenu();
    const quoteOption = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent.includes("引用"),
    );
    assert(quoteOption instanceof HTMLElement, "Missing quote option");
    flushSync(() => quoteOption.click());
    await waitForMenu();

    expect(editor.document.some((block) => block.type === "quote")).toBe(true);
    expect(editor.document.filter(isEmptyParagraphBlock)).toHaveLength(0);
    doc.destroy();
  });
});

describe("selection restoration on cancel", () => {
  it("restores mid-codeBlock caret offset and cross-block range selection without mutating Y.Doc or Undo", async () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    mountEditor(editor);
    const para = editor.document[0];
    editor.updateBlock(para, { content: "hello world" });
    const code = editor.insertBlocks(
      [{ type: "codeBlock", content: "const alpha = 1;" }],
      para,
      "after",
    )[0];
    await waitForMenu();

    const undoManager = yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager;
    undoManager?.stopCapturing();
    const initialUndo = undoStackLength(undoManager);
    const updates: Uint8Array[] = [];
    doc.on("update", (u: Uint8Array) => updates.push(u));

    // 1. Mid-codeBlock caret (offset 6 inside "const alpha = 1;") stays untouched when menu opens & cancels
    setSelectionOffset(editor, 1, 6);
    expect(editor.prosemirrorState.selection.$from.parentOffset).toBe(6);
    flushSync(() => openEditorInsertMenu(editor, code.id));
    await waitForMenu();
    expect(editor.getTextCursorPosition().block.id).toBe(code.id);
    expect(editor.prosemirrorState.selection.$from.parentOffset).toBe(6);
    flushSync(() => closeEditorInsertMenu(editor));
    await waitForMenu();
    expect(editor.getTextCursorPosition().block.id).toBe(code.id);
    expect(editor.prosemirrorState.selection.$from.parentOffset).toBe(6);

    // 2. Range selection in para while SideMenu + targets code block stays intact throughout
    setSelectionOffset(editor, 0, 2, 5);
    const getSelectedText = () => {
      const { doc: pmDoc, selection } = editor.prosemirrorState;
      return pmDoc.textBetween(selection.from, selection.to);
    };
    expect(getSelectedText()).toBe("llo");
    flushSync(() => openEditorInsertMenu(editor, code.id));
    await waitForMenu();
    expect(getSelectedText()).toBe("llo");
    flushSync(() => closeEditorInsertMenu(editor));
    await waitForMenu();

    expect(editor.getTextCursorPosition().block.id).toBe(para.id);
    expect(getSelectedText()).toBe("llo");
    expect(updates).toHaveLength(0);
    expect(undoStackLength(undoManager)).toBe(initialUndo);
    doc.destroy();
  });

  it("restores CRDT-shifted selection and falls back safely when the original block is remotely deleted", async () => {
    const doc1 = new Y.Doc();
    const doc2 = new Y.Doc();
    const editor1 = createCollaborativeEditor(doc1);
    const editor2 = createCollaborativeEditor(doc2);
    mountEditor(editor1);
    const first = editor1.document[0];
    editor1.updateBlock(first, { content: "hello world" });
    const second = editor1.insertBlocks(
      [{ type: "paragraph", content: "target" }],
      first,
      "after",
    )[0];
    Y.applyUpdate(doc2, Y.encodeStateAsUpdate(doc1));
    await waitForMenu();

    setSelectionOffset(editor1, 0, 6, 11);
    expect(
      editor1.prosemirrorState.doc.textBetween(
        editor1.prosemirrorState.selection.from,
        editor1.prosemirrorState.selection.to,
      ),
    ).toBe("world");
    flushSync(() => openEditorInsertMenu(editor1, second.id));
    await waitForMenu();

    // Remote client inserts block before first
    const remoteFirst = editor2.document[0];
    editor2.insertBlocks([{ type: "paragraph", content: "remote prefix" }], remoteFirst, "before");
    Y.applyUpdate(doc1, Y.encodeStateAsUpdate(doc2));
    await waitForMenu();

    flushSync(() => closeEditorInsertMenu(editor1));
    await waitForMenu();
    expect(
      editor1.prosemirrorState.doc.textBetween(
        editor1.prosemirrorState.selection.from,
        editor1.prosemirrorState.selection.to,
      ),
    ).toBe("world");

    // Open again on shifted first block, then remotely delete it
    flushSync(() => openEditorInsertMenu(editor1, second.id));
    await waitForMenu();
    editor2.removeBlocks([remoteFirst]);
    Y.applyUpdate(doc1, Y.encodeStateAsUpdate(doc2));
    await waitForMenu();

    expect(() => flushSync(() => closeEditorInsertMenu(editor1))).not.toThrow();
    await waitForMenu();
    expect(editor1.document.length).toBeGreaterThan(0);
    doc1.destroy();
    doc2.destroy();
  });
});

describe("partial query group uniqueness and keyboard selection parity", () => {
  it("renders unique group labels for '/a' without React key warnings and inserts the ArrowDown/Up selected item", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    mountEditor(editor);
    const first = editor.document[0];
    editor.setTextCursorPosition(first, "end");
    flushSync(() => openWithQuery(editor, "a"));
    await waitForMenu();

    const groups = Array.from(container.querySelectorAll('[role="group"]')).map(firstChildText);
    expect(groups.length).toBeGreaterThan(1);
    expect(new Set(groups).size).toBe(groups.length);
    const keyErrors = consoleError.mock.calls.filter((args) =>
      args.some((arg) => String(arg).includes("same key")),
    );
    expect(keyErrors).toHaveLength(0);

    const domEl = editor.domElement;
    assert(domEl, "Missing domElement");
    for (const key of ["ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown", "ArrowUp"]) {
      flushSync(() => {
        domEl.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      });
    }
    await waitForMenu();

    const selected = container.querySelector('[role="option"][aria-selected="true"]');
    const selectedTitle = selected?.querySelector(".bn-ak-suggestion-menu-item-title")?.textContent;
    expect(selectedTitle).toBeTruthy();

    flushSync(() => {
      domEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await waitForMenu();
    expect(selectedTitle).toContain("見出し");
    expect(editor.document[0]?.type).toBe("heading");
    doc.destroy();
  });
});

function isEmptyParagraphBlock(block: { type: string; content?: unknown }) {
  return block.type === "paragraph" && Array.isArray(block.content) && block.content.length === 0;
}

function undoStackLength(undoManager: { undoStack: unknown[] } | undefined) {
  return undoManager?.undoStack.length ?? 0;
}

function firstChildText(el: Element) {
  return el.firstElementChild?.textContent ?? "";
}
