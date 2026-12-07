import { BlockNoteEditor } from "@blocknote/core";
import { SuggestionMenu } from "@blocknote/core/extensions";
import { ja } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import { BlockNoteViewRaw, ComponentsContext } from "@blocknote/react";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import * as Y from "yjs";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import { openEditorInsertMenu, type VeyloEditor } from "@/ui/editor/editor-commands.client";
import { editorComponents } from "@/ui/editor/editor-components.client";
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
          ),
        ),
      ),
    );
  });
}

function triggerSlashInEditor(editor: VeyloEditor) {
  editor.focus();
  const view = editor.prosemirrorView;
  const from = view.state.selection.from;
  view.someProp("handleTextInput", (fn) =>
    fn(view, from, from, "/", () => view.state.tr.insertText("/")),
  );
}

async function waitForMenu() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 25));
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

describe("consecutive code blocks and failed-open target cleanup", () => {
  it("opens '+' on consecutive code blocks using nearest non-code anchor and inserts after the target code block", async () => {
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
    const trailing = editor.insertBlocks(
      [{ type: "paragraph", content: "end" }],
      codeB,
      "after",
    )[0];
    await waitForMenu();

    editor.setTextCursorPosition(codeB, "end");
    flushSync(() => openEditorInsertMenu(editor, codeB.id));
    await waitForMenu();

    expect(editor.getExtension(SuggestionMenu)?.shown()).toBe(true);
    const dividerOption = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent.includes("区切り線"),
    );
    if (!(dividerOption instanceof HTMLElement)) throw new Error("Missing divider option");
    flushSync(() => dividerOption.click());
    await waitForMenu();

    expect(editor.document.map((b) => [b.id, b.type])).toEqual([
      [intro.id, "paragraph"],
      [codeA.id, "codeBlock"],
      [codeB.id, "codeBlock"],
      [editor.document[3]?.id, "divider"],
      [trailing.id, "paragraph"],
    ]);
    doc.destroy();
  });

  it("clears pending target if '+' fails to open (code-only doc) so subsequent '/' inserts at the typed block", async () => {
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

    editor.setTextCursorPosition(codeB, "end");
    flushSync(() => openEditorInsertMenu(editor, codeB.id));
    await waitForMenu();
    expect(editor.getExtension(SuggestionMenu)?.shown()).toBe(false);

    const otherPara = editor.insertBlocks([{ type: "paragraph", content: "" }], codeB, "after")[0];
    editor.setTextCursorPosition(otherPara, "end");
    flushSync(() => triggerSlashInEditor(editor));
    await waitForMenu();
    const quoteOption = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent.includes("引用"),
    );
    if (!(quoteOption instanceof HTMLElement)) throw new Error("Missing quote option");
    flushSync(() => quoteOption.click());
    await waitForMenu();

    expect(editor.document[0]?.id).toBe(codeA.id);
    expect(editor.document[1]?.id).toBe(codeB.id);
    expect(editor.document[2]?.type).toBe("quote");
    expect(editor.document).toHaveLength(3);
    doc.destroy();
  });
});

describe("non-cancel dismiss preserves user selection and focus", () => {
  it("does not restore pre-open selection when user moves to another paragraph or blurs to external input", async () => {
    const doc = new Y.Doc();
    const editor = createCollaborativeEditor(doc);
    mountWithExternalInput(editor);
    const p1 = editor.document[0];
    editor.updateBlock(p1, { content: "first" });
    const p2 = editor.insertBlocks([{ type: "paragraph", content: "second" }], p1, "after")[0];
    const p3 = editor.insertBlocks([{ type: "paragraph", content: "third" }], p2, "after")[0];
    await waitForMenu();

    // 1. Open '+' targeting p2 while cursor is in p1, then click p3 to dismiss & move selection.
    editor.setTextCursorPosition(p1, "end");
    flushSync(() => openEditorInsertMenu(editor, p2.id));
    await waitForMenu();
    expect(editor.getExtension(SuggestionMenu)?.shown()).toBe(true);

    const p3Element = container.querySelector(`[data-id="${CSS.escape(p3.id)}"]`);
    if (!(p3Element instanceof HTMLElement)) throw new Error("Missing p3 element");
    editor.domElement?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    editor.setTextCursorPosition(p3, "end");
    flushSync(() => editor.getExtension(SuggestionMenu)?.closeMenu());
    await waitForMenu();

    expect(editor.getExtension(SuggestionMenu)?.shown()).toBe(false);
    expect(editor.getTextCursorPosition().block.id).toBe(p3.id);

    // 2. Open '+' on p2, then blur to external input: focus must stay on external input.
    flushSync(() => openEditorInsertMenu(editor, p2.id));
    await waitForMenu();
    const externalInput = container.querySelector('input[aria-label="外部入力"]');
    if (!(externalInput instanceof HTMLInputElement)) throw new Error("Missing external input");
    editor.domElement?.dispatchEvent(new FocusEvent("blur"));
    externalInput.focus();
    flushSync(() => editor.getExtension(SuggestionMenu)?.closeMenu());
    await waitForMenu();

    expect(document.activeElement).toBe(externalInput);
    doc.destroy();
  });
});
