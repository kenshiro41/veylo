import { BlockNoteEditor } from "@blocknote/core";
import { ja } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import { BlockNoteViewRaw, ComponentsContext } from "@blocknote/react";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { yUndoPluginKey } from "y-prosemirror";
import * as Y from "yjs";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import {
  closeEditorInsertMenu,
  getEditorInsertMenuState,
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

function mountWithExternalInput(editor: VeyloEditor) {
  flushSync(() => {
    root.render(
      createElement(
        "div",
        null,
        createElement("input", { "aria-label": "外部入力" }),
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
      ),
    );
  });
}

async function waitForMenu(ms = 25) {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForEmojiOption(): Promise<HTMLButtonElement> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const first = container.querySelector('.bn-insert-emoji-grid [role="option"]');
    if (first instanceof HTMLButtonElement) return first;
    await waitForMenu(50);
  }
  throw new Error("Missing emoji option");
}

function findOption(labelPrefix: string): HTMLElement {
  const option = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
    el.textContent.includes(labelPrefix),
  );
  if (!(option instanceof HTMLElement)) throw new Error(`Missing option ${labelPrefix}`);
  return option;
}

function trackDocAndUndo(doc: Y.Doc, editor: VeyloEditor) {
  const undoManager = yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager;
  undoManager?.stopCapturing();
  const initialUndo = undoManager?.undoStack.length ?? 0;
  const updates: Uint8Array[] = [];
  doc.on("update", (u: Uint8Array) => updates.push(u));
  return {
    expectUnchanged: () => {
      expect(updates).toHaveLength(0);
      expect(undoManager?.undoStack.length ?? 0).toBe(initialUndo);
    },
  };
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

describe("all-codeBlock insert menu contract", () => {
  it("opens '+' on code-only documents without Y.Doc/Undo changes and inserts after target codeBlock", async () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    mountWithExternalInput(editor);
    const codeA = editor.updateBlock(editor.document[0], {
      type: "codeBlock",
      content: "const a = 1;",
    });
    const codeB = editor.insertBlocks(
      [{ type: "codeBlock", content: "const b = 2;" }],
      codeA,
      "after",
    )[0];
    await waitForMenu();
    const tracker = trackDocAndUndo(doc, editor);

    editor.setTextCursorPosition(codeB, "end");
    flushSync(() => openEditorInsertMenu(editor, codeB.id));
    await waitForMenu();
    expect(getEditorInsertMenuState(editor)).toEqual({ kind: "commands", targetBlockId: codeB.id });
    expect(container.querySelector('[role="listbox"]')).not.toBeNull();
    tracker.expectUnchanged();

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await waitForMenu();
    expect(getEditorInsertMenuState(editor).kind).toBe("closed");
    tracker.expectUnchanged();

    flushSync(() => openEditorInsertMenu(editor, codeB.id));
    await waitForMenu();
    flushSync(() => findOption("区切り線").click());
    await waitForMenu();

    expect(editor.document.map((b) => b.type)).toEqual([
      "codeBlock",
      "codeBlock",
      "divider",
      "paragraph",
    ]);
    expect(editor.document[0]?.id).toBe(codeA.id);
    expect(editor.document[1]?.id).toBe(codeB.id);
    doc.destroy();
  });
});

describe("emoji command honors targetBlockId without mutating adjacent blocks", () => {
  it("opens emoji picker from codeBlock '+' without touching tail paragraph, cancels cleanly, and inserts after target", async () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    mountWithExternalInput(editor);
    const intro = editor.document[0];
    editor.updateBlock(intro, { content: "intro" });
    const codeA = editor.insertBlocks(
      [{ type: "codeBlock", content: "const a = 1;" }],
      intro,
      "after",
    )[0];
    const codeB = editor.insertBlocks(
      [{ type: "codeBlock", content: "const b = 2;" }],
      codeA,
      "after",
    )[0];
    const tail = editor.insertBlocks([{ type: "paragraph", content: "tail" }], codeB, "after")[0];
    await waitForMenu();
    const tracker = trackDocAndUndo(doc, editor);

    flushSync(() => openEditorInsertMenu(editor, codeB.id));
    await waitForMenu();
    flushSync(() => findOption("絵文字").click());
    await waitForMenu();
    expect(getEditorInsertMenuState(editor)).toEqual({
      kind: "emoji",
      targetBlockId: codeB.id,
      mode: "after",
    });
    tracker.expectUnchanged();
    expect(editor.getBlock(tail.id)?.content).toEqual([{ type: "text", text: "tail", styles: {} }]);

    const searchInput = container.querySelector('input[aria-label="絵文字を検索"]');
    if (!(searchInput instanceof HTMLInputElement)) throw new Error("Missing emoji search input");
    searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await waitForMenu();
    expect(getEditorInsertMenuState(editor).kind).toBe("closed");
    tracker.expectUnchanged();

    flushSync(() => openEditorInsertMenu(editor, codeB.id));
    await waitForMenu();
    flushSync(() => findOption("絵文字").click());
    const emojiButton = await waitForEmojiOption();
    const chosenEmoji = emojiButton.textContent;
    flushSync(() => emojiButton.click());
    await waitForMenu();

    expect(getEditorInsertMenuState(editor).kind).toBe("closed");
    expect(editor.document.map((b) => b.type)).toEqual([
      "paragraph",
      "codeBlock",
      "codeBlock",
      "paragraph",
      "paragraph",
    ]);
    expect(editor.document[3]?.content).toEqual([{ type: "text", text: chosenEmoji, styles: {} }]);
    expect(editor.document[4]?.content).toEqual([{ type: "text", text: "tail", styles: {} }]);
    doc.destroy();
  });
});

describe("non-cancel dismiss preserves user selection and focus", () => {
  it("closes without restoring prior selection when moving selection or focusing an external input", async () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    mountWithExternalInput(editor);
    const p1 = editor.document[0];
    editor.updateBlock(p1, { content: "first" });
    const p2 = editor.insertBlocks([{ type: "paragraph", content: "second" }], p1, "after")[0];
    const p3 = editor.insertBlocks([{ type: "paragraph", content: "third" }], p2, "after")[0];
    await waitForMenu();

    editor.setTextCursorPosition(p1, "end");
    flushSync(() => openEditorInsertMenu(editor, p2.id));
    await waitForMenu();
    editor.setTextCursorPosition(p3, "end");
    flushSync(() => closeEditorInsertMenu(editor));
    await waitForMenu();
    expect(editor.getTextCursorPosition().block.id).toBe(p3.id);

    flushSync(() => openEditorInsertMenu(editor, p2.id));
    await waitForMenu();
    const externalInput = container.querySelector('input[aria-label="外部入力"]');
    if (!(externalInput instanceof HTMLInputElement)) throw new Error("Missing external input");
    externalInput.focus();
    await waitForMenu();

    expect(getEditorInsertMenuState(editor).kind).toBe("closed");
    expect(document.activeElement).toBe(externalInput);
    doc.destroy();
  });
});
