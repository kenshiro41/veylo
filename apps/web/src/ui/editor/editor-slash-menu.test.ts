import { BlockNoteEditor } from "@blocknote/core";
import { ja } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import { BlockNoteViewRaw, ComponentsContext } from "@blocknote/react";
import { createElement, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { yUndoPluginKey } from "y-prosemirror";
import * as Y from "yjs";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import {
  closeEditorInsertMenu,
  commitEditorBlockInsert,
  getEditorInsertMenuState,
  openEditorInsertMenu,
  type VeyloEditor,
} from "@/ui/editor/editor-commands.client";
import { editorComponents } from "@/ui/editor/editor-components.client";
import { EditorInsertMenuController } from "@/ui/editor/editor-insert-menu.client";
import {
  EditorSlashMenuController,
  EditorSlashMenuView,
} from "@/ui/editor/editor-slash-menu.client";
import css from "@/styles.css?inline";
import themeStyles from "@/ui/editor/editor-theme.module.css";
import styles from "@/ui/editor/editor.module.css";

let root: Root;
let container: HTMLDivElement;
let styleSheet: HTMLStyleElement;
const noopSelect = () => {};

function SlashMenuA11yHarness() {
  const [empty, setEmpty] = useState(false);
  return createElement(
    "div",
    {
      className: `veylo-editor bn-root ${styles.root} ${themeStyles.theme}`,
      "data-color-scheme": "dark",
    },
    createElement("input", { "aria-label": "入力", defaultValue: "/" }),
    createElement("button", { type: "button", onClick: () => setEmpty(true) }, "空にする"),
    createElement(EditorSlashMenuView, {
      items: empty
        ? []
        : [
            {
              key: "heading",
              title: "見出し 1",
              group: "基本",
              iconName: "heading1",
              badge: "Ctrl+Alt+1",
              shortcut: "Mod-Alt-1",
            },
          ],
      selectedIndex: empty ? undefined : 0,
      onSelect: noopSelect,
    }),
  );
}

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

function mountEditor(editor: VeyloEditor, dark: boolean) {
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
            className: `veylo-editor ${styles.root} ${themeStyles.theme}`,
            editor,
            theme: dark ? "dark" : "light",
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
});

describe("non-mutating insert menu contract", () => {
  it("opening and cancelling insert menu from empty, non-empty, and code blocks causes zero Y.Doc or Undo mutations", async () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    mountEditor(editor, false);
    const first = editor.document[0];
    editor.updateBlock(first, { content: "既存の段落" });
    const empty = editor.insertBlocks([{ type: "paragraph" }], first, "after")[0];
    const code = editor.insertBlocks(
      [{ type: "codeBlock", content: "const x = 1;" }],
      empty,
      "after",
    )[0];
    await Promise.resolve();

    const undoManager = yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager;
    const initialUndoLen = undoStackLength(undoManager);
    const docUpdateSpy = vi.fn();
    doc.on("update", docUpdateSpy);

    const beforeSnapshot = JSON.stringify(editor.document);

    // 1. Open on non-empty paragraph and cancel
    editor.setTextCursorPosition(first, "end");
    flushSync(() => openEditorInsertMenu(editor, first.id));
    expect(getEditorInsertMenuState(editor)).toStrictEqual({
      kind: "commands",
      targetBlockId: first.id,
    });
    expect(docUpdateSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(editor.document)).toBe(beforeSnapshot);
    flushSync(() => closeEditorInsertMenu(editor));
    expect(getEditorInsertMenuState(editor).kind).toBe("closed");
    expect(docUpdateSpy).not.toHaveBeenCalled();

    // 2. Open on empty paragraph and cancel
    editor.setTextCursorPosition(empty, "end");
    flushSync(() => openEditorInsertMenu(editor, empty.id));
    expect(getEditorInsertMenuState(editor)).toStrictEqual({
      kind: "commands",
      targetBlockId: empty.id,
    });
    expect(docUpdateSpy).not.toHaveBeenCalled();
    flushSync(() => closeEditorInsertMenu(editor));
    expect(docUpdateSpy).not.toHaveBeenCalled();

    // 3. Open on codeBlock and cancel (keeps cursor untouched without mutating doc)
    editor.setTextCursorPosition(code, "end");
    flushSync(() => openEditorInsertMenu(editor, code.id));
    expect(getEditorInsertMenuState(editor)).toStrictEqual({
      kind: "commands",
      targetBlockId: code.id,
    });
    expect(docUpdateSpy).not.toHaveBeenCalled();
    flushSync(() => closeEditorInsertMenu(editor));
    expect(docUpdateSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(editor.document)).toBe(beforeSnapshot);
    expect(undoStackLength(undoManager)).toBe(initialUndoLen);

    doc.off("update", docUpdateSpy);
    doc.destroy();
  });

  it("commits block insertion on non-empty block after target and reverts in one undo step", () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    mountEditor(editor, false);
    const first = editor.document[0];
    editor.updateBlock(first, { content: "保持される段落" });
    const undoManager = yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager;
    undoManager?.stopCapturing();

    commitEditorBlockInsert(
      editor,
      { type: "heading", props: { level: 2 } },
      { targetBlockId: first.id },
    );
    expect(editor.document).toHaveLength(2);
    expect(editor.document[0]?.content).toStrictEqual([
      { type: "text", text: "保持される段落", styles: {} },
    ]);
    expect(editor.document[1]?.type).toBe("heading");

    undoManager?.undo();
    expect(editor.document).toHaveLength(1);
    expect(editor.document[0]?.type).toBe("paragraph");
    doc.destroy();
  });
});

describe("EditorSlashMenuView and portal theme boundaries", () => {
  it("exposes listbox, groups, options, key shortcuts, and empty status without stealing focus", () => {
    flushSync(() => root.render(createElement(SlashMenuA11yHarness)));
    const input = container.querySelector("input");
    assert(input, "Missing input");
    input.focus();

    const listbox = container.querySelector('[role="listbox"]');
    expect(listbox?.getAttribute("aria-label")).toBe("ブロックを挿入");
    expect(container.querySelectorAll('[role="group"]')).toHaveLength(1);
    const option = container.querySelector('[role="option"]');
    expect(option?.getAttribute("aria-selected")).toBe("true");
    expect(option?.getAttribute("aria-keyshortcuts")).toBe("Mod-Alt-1");

    const status = container.querySelector('output[aria-label="検索結果"]');
    expect(status?.textContent).toBe("");

    flushSync(() => {
      container.querySelector("button")?.click();
    });
    expect(status?.textContent).toBe("一致するブロックがありません");
    expect(document.activeElement).toBe(input);
  });

  it("renders slash menu inside the themed portal boundary with layer <= --layer-popover", async () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    mountEditor(editor, true);
    const first = editor.document[0];
    editor.setTextCursorPosition(first, "end");
    flushSync(() => openEditorInsertMenu(editor, first.id));
    await new Promise((resolve) => setTimeout(resolve, 30));

    const menu = container.querySelector(".bn-suggestion-menu");
    assert(menu, "Missing slash menu");
    const themedRoot = menu.closest('.veylo-editor[data-color-scheme="dark"]');
    expect(themedRoot).not.toBeNull();
    expect(getComputedStyle(menu).backgroundColor).toBe("rgb(0, 0, 0)");
    expect(getComputedStyle(menu).color).toBe("rgb(237, 237, 237)");

    const floatingWrapper = menu.parentElement;
    assert(floatingWrapper, "Missing floating wrapper");
    expect(Number(getComputedStyle(floatingWrapper).zIndex)).toBeLessThanOrEqual(70);
    doc.destroy();
  });

  it("scrolls only the menu list container when selection changes without scrolling the page", () => {
    const items = Array.from({ length: 12 }, (_, index) => ({
      key: `item-${index}`,
      title: `項目 ${index}`,
      group: "基本" as const,
      iconName: "text" as const,
    }));
    flushSync(() => {
      root.render(
        createElement(
          "div",
          { style: { height: "200px", overflowY: "auto" } },
          createElement("div", { style: { height: "1200px" } }),
          createElement(EditorSlashMenuView, { items, selectedIndex: 0, onSelect: noopSelect }),
        ),
      );
    });
    const outer = container.firstElementChild;
    const list = container.querySelector(".bn-suggestion-menu-list");
    assert(outer instanceof HTMLElement, "Missing outer container");
    assert(list instanceof HTMLElement, "Missing list container");
    outer.scrollTop = 900;
    list.style.maxHeight = "120px";
    list.style.overflowY = "auto";
    flushSync(() => {
      root.render(
        createElement(
          "div",
          { style: { height: "200px", overflowY: "auto" } },
          createElement("div", { style: { height: "1200px" } }),
          createElement(EditorSlashMenuView, { items, selectedIndex: 11, onSelect: noopSelect }),
        ),
      );
    });
    expect(outer.scrollTop).toBe(900);
    expect(list.scrollTop).toBeGreaterThan(0);
  });
});

function undoStackLength(undoManager: { undoStack: unknown[] } | undefined) {
  return undoManager?.undoStack.length ?? 0;
}
