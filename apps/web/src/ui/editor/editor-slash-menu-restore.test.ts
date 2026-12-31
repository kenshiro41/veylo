import { BlockNoteEditor } from "@blocknote/core";
import { ja } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import { BlockNoteViewRaw, ComponentsContext } from "@blocknote/react";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, assert, beforeEach, describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { yUndoPluginKey } from "y-prosemirror";
import * as Y from "yjs";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import {
  closeEditorInsertMenu,
  commitEditorBlockInsert,
  commitEditorEmojiInsert,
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

function mountWithExternalInput(editor: VeyloEditor, trigger?: { getTargetId: () => string }) {
  flushSync(() => {
    root.render(
      createElement(
        "div",
        null,
        trigger
          ? createElement(
              "button",
              {
                type: "button",
                "aria-label": "挿入トリガー",
                onClick: (event) => {
                  const id = trigger.getTargetId();
                  if (id) openEditorInsertMenu(editor, id, event.currentTarget);
                },
              },
              "+",
            )
          : null,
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

async function waitForEmojiOption(): Promise<HTMLElement> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const first = container.querySelector('.bn-insert-emoji-grid [role="option"]');
    if (first instanceof HTMLElement) return first;
    await waitForMenu(50);
  }
  throw new Error("Missing emoji option");
}

function findOption(labelPrefix: string): HTMLElement {
  const option = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
    el.textContent.includes(labelPrefix),
  );
  assert(option instanceof HTMLElement, `Missing option ${labelPrefix}`);
  return option;
}

function trackDocAndUndo(doc: Y.Doc, editor: VeyloEditor) {
  const undoManager = yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager;
  assert(undoManager);
  undoManager.stopCapturing();
  const initialUndo = undoManager.undoStack.length;
  const updates: Uint8Array[] = [];
  doc.on("update", (u: Uint8Array) => updates.push(u));
  return {
    expectUnchanged: () => {
      expect(updates).toHaveLength(0);
      expect(undoManager.undoStack).toHaveLength(initialUndo);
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
    expect(getEditorInsertMenuState(editor)).toStrictEqual({
      kind: "commands",
      targetBlockId: codeB.id,
    });
    expect(container.querySelector('[role="listbox"]')).not.toBeNull();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("ブロックを検索");
    tracker.expectUnchanged();

    await userEvent.keyboard("{Escape}");
    await waitForMenu();
    expect(getEditorInsertMenuState(editor).kind).toBe("closed");
    tracker.expectUnchanged();

    flushSync(() => openEditorInsertMenu(editor, codeB.id));
    await waitForMenu();
    flushSync(() => findOption("区切り線").click());
    await waitForMenu();

    expect(editor.document.map((b) => b.type)).toStrictEqual([
      "codeBlock",
      "codeBlock",
      "divider",
      "paragraph",
    ]);
    expect(editor.document[0].id).toBe(codeA.id);
    expect(editor.document[1].id).toBe(codeB.id);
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
    expect(getEditorInsertMenuState(editor)).toStrictEqual({
      kind: "emoji",
      targetBlockId: codeB.id,
      mode: "after",
    });
    tracker.expectUnchanged();
    const tailBlock = editor.getBlock(tail.id);
    assert(tailBlock);
    expect(tailBlock.content).toStrictEqual([{ type: "text", text: "tail", styles: {} }]);

    const searchInput = container.querySelector('input[aria-label="絵文字を検索"]');
    assert(searchInput instanceof HTMLInputElement);
    expect(document.activeElement).toBe(searchInput);
    await userEvent.keyboard("{Escape}");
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
    expect(editor.document.map((b) => b.type)).toStrictEqual([
      "paragraph",
      "codeBlock",
      "codeBlock",
      "paragraph",
      "paragraph",
    ]);
    expect(editor.document[3].content).toStrictEqual([
      { type: "text", text: chosenEmoji, styles: {} },
    ]);
    expect(editor.document[4].content).toStrictEqual([{ type: "text", text: "tail", styles: {} }]);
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
    assert(externalInput instanceof HTMLInputElement);
    externalInput.focus();
    await waitForMenu();

    expect(getEditorInsertMenuState(editor).kind).toBe("closed");
    expect(document.activeElement).toBe(externalInput);
    doc.destroy();
  });
});

describe("remote target invalidation prevents fallback mutations", () => {
  it("closes on remote deletion or reparenting and aborts explicit-target commits without mutating other blocks", async () => {
    const doc1 = new Y.Doc();
    const editor1 = createCollaborativeEditor(doc1);
    mountWithExternalInput(editor1);

    const blockA = editor1.document[0];
    editor1.updateBlock(blockA, { content: "anchor-A" });
    const blockB = editor1.insertBlocks(
      [{ type: "paragraph", content: "target-B" }],
      blockA,
      "after",
    )[0];

    const doc2 = new Y.Doc();
    Y.applyUpdate(doc2, Y.encodeStateAsUpdate(doc1));
    const editor2 = createCollaborativeEditor(doc2);
    const remoteContainer = document.createElement("div");
    document.body.appendChild(remoteContainer);
    const remoteRoot = createRoot(remoteContainer);
    flushSync(() => {
      remoteRoot.render(
        createElement(
          BlockNoteViewRaw<
            typeof editorSchema.blockSchema,
            typeof editorSchema.inlineContentSchema,
            typeof editorSchema.styleSchema
          >,
          { editor: editor2, theme: "light" },
        ),
      );
    });
    await waitForMenu();

    try {
      // 1. Remote deletion closes open menu and explicit-target commits must not touch blockA or Undo
      editor1.setTextCursorPosition(blockA, "end");
      flushSync(() => openEditorInsertMenu(editor1, blockB.id));
      await waitForMenu();
      expect(getEditorInsertMenuState(editor1)).toStrictEqual({
        kind: "commands",
        targetBlockId: blockB.id,
      });

      editor2.removeBlocks([blockB.id]);
      Y.applyUpdate(doc1, Y.encodeStateAsUpdate(doc2));
      await waitForMenu();

      expect(getEditorInsertMenuState(editor1).kind).toBe("closed");
      const tracker = trackDocAndUndo(doc1, editor1);
      commitEditorBlockInsert(editor1, { type: "divider" }, { targetBlockId: blockB.id });
      commitEditorEmojiInsert(editor1, "🎉", blockB.id, "after");
      commitEditorEmojiInsert(editor1, "🎉", blockB.id, "inline");
      expect(editor1.document).toHaveLength(1);
      expect(editor1.document[0].content).toStrictEqual([
        { type: "text", text: "anchor-A", styles: {} },
      ]);
      tracker.expectUnchanged();

      // Inline emoji must also abort when cursor no longer points at the explicit target block
      const blockC = editor1.insertBlocks(
        [{ type: "paragraph", content: "target-C" }],
        blockA,
        "after",
      )[0];
      editor1.setTextCursorPosition(blockC, "end");
      commitEditorEmojiInsert(editor1, "🔥", blockA.id, "inline");
      expect(editor1.document[0].content).toStrictEqual([
        { type: "text", text: "anchor-A", styles: {} },
      ]);
      expect(editor1.document[1].content).toStrictEqual([
        { type: "text", text: "target-C", styles: {} },
      ]);

      // 2. Remote reparenting invalidates open insert menu anchored to the moved block
      Y.applyUpdate(doc2, Y.encodeStateAsUpdate(doc1));
      await waitForMenu();
      flushSync(() => openEditorInsertMenu(editor1, blockC.id));
      await waitForMenu();
      expect(getEditorInsertMenuState(editor1).kind).toBe("commands");

      editor2.setTextCursorPosition(blockC.id, "end");
      editor2.nestBlock();
      Y.applyUpdate(doc1, Y.encodeStateAsUpdate(doc2));
      await waitForMenu();
      expect(getEditorInsertMenuState(editor1).kind).toBe("closed");
    } finally {
      flushSync(() => remoteRoot.unmount());
      remoteContainer.remove();
      doc1.destroy();
      doc2.destroy();
    }
  });
});

describe("insert menu owns keyboard focus and ARIA combobox contract", () => {
  it("filters via combobox without touching Y.Doc and executes active item on Enter", async () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    let targetId = "";
    mountWithExternalInput(editor, { getTargetId: () => targetId });

    const blockA = editor.document[0];
    editor.updateBlock(blockA, { content: "keep-text" });
    targetId = blockA.id;
    await waitForMenu();

    const triggerButton = container.querySelector('button[aria-label="挿入トリガー"]');
    assert(triggerButton instanceof HTMLButtonElement);
    const tracker = trackDocAndUndo(doc, editor);

    editor.setTextCursorPosition(blockA, "end");
    await userEvent.click(triggerButton);
    await waitForMenu();

    const combobox = container.querySelector('[role="combobox"][aria-label="ブロックを検索"]');
    assert(combobox instanceof HTMLInputElement);
    expect(document.activeElement).toBe(combobox);
    expect(combobox.getAttribute("aria-controls")).toBe("bn-insert-menu");
    const listbox = document.getElementById("bn-insert-menu");
    assert(listbox instanceof HTMLElement);
    expect(listbox.getAttribute("role")).toBe("listbox");

    // Typing inside + menu filters options without mutating Y.Doc or paragraph text
    await userEvent.keyboard("heading");
    await waitForMenu();
    tracker.expectUnchanged();
    const originalBlock = editor.getBlock(blockA.id);
    assert(originalBlock);
    expect(originalBlock.content).toStrictEqual([{ type: "text", text: "keep-text", styles: {} }]);

    await userEvent.keyboard("{ArrowDown}");
    await waitForMenu();
    const activeId = combobox.getAttribute("aria-activedescendant");
    assert(activeId);
    const activeOption = document.getElementById(activeId);
    assert(activeOption instanceof HTMLElement);
    expect(activeOption.getAttribute("role")).toBe("option");
    expect(activeOption.textContent).toContain("見出し 2");

    await userEvent.keyboard("{Enter}");
    await waitForMenu();
    expect(getEditorInsertMenuState(editor).kind).toBe("closed");
    expect(editor.document[0].content).toStrictEqual([
      { type: "text", text: "keep-text", styles: {} },
    ]);
    const heading = editor.document[1];
    expect(heading).toMatchObject({ type: "heading", props: { level: 2 }, content: [] });
    expect(editor.isFocused()).toBe(true);
    const undoManager = yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager;
    assert(undoManager);
    undoManager.stopCapturing();
    await userEvent.keyboard("edit-probe");
    expect(editor.document[1].content).toStrictEqual([
      { type: "text", text: "edit-probe", styles: {} },
    ]);
    const modifier = undoModifierKey();
    await userEvent.keyboard(`{${modifier}>}z{/${modifier}}`);
    expect(editor.document[0].content).toStrictEqual([
      { type: "text", text: "keep-text", styles: {} },
    ]);
    expect(editor.document).toHaveLength(2);
    expect(editor.document[1]).toMatchObject({
      id: heading.id,
      type: "heading",
      props: { level: 2 },
    });
    expect(editor.document[1].content).toStrictEqual([]);

    doc.destroy();
  });

  it("restores origin focus on Escape and closes cleanly when Tab exits the menu", async () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    let targetId = "";
    mountWithExternalInput(editor, { getTargetId: () => targetId });

    const blockA = editor.document[0];
    editor.updateBlock(blockA, { content: "keep-text" });
    targetId = blockA.id;
    await waitForMenu();

    const triggerButton = container.querySelector('button[aria-label="挿入トリガー"]');
    assert(triggerButton instanceof HTMLButtonElement);
    const tracker = trackDocAndUndo(doc, editor);

    await userEvent.click(triggerButton);
    await waitForMenu();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("ブロックを検索");
    await userEvent.keyboard("{Escape}");
    await waitForMenu();
    expect(getEditorInsertMenuState(editor).kind).toBe("closed");
    expect(document.activeElement).toBe(triggerButton);
    tracker.expectUnchanged();

    await userEvent.click(triggerButton);
    await waitForMenu();
    await userEvent.keyboard("{Tab}");
    await waitForMenu();
    expect(getEditorInsertMenuState(editor).kind).toBe("closed");
    tracker.expectUnchanged();

    doc.destroy();
  });
});

function undoModifierKey() {
  return /Mac|iPhone|iPad|iPod/.test(navigator.platform) ? "Meta" : "Control";
}
