import { BlockNoteEditor } from "@blocknote/core";
import { ja } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import {
  BlockNoteViewRaw,
  ComponentsContext,
  FormattingToolbar,
  UIModeContext,
} from "@blocknote/react";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { yUndoPluginKey } from "y-prosemirror";
import * as Y from "yjs";
import { CALLOUT_VARIANT_META } from "@/application/pages/editor-block-models";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import { getEditorInsertMenuState, type VeyloEditor } from "@/ui/editor/editor-commands.client";
import { editorComponents } from "@/ui/editor/editor-components.client";
import { EditorInsertMenuController } from "@/ui/editor/editor-insert-menu.client";
import { EditorSlashMenuController } from "@/ui/editor/editor-slash-menu.client";
import { CompactFormattingToolbarController } from "@/ui/editor/editor-toolbar.client";
import { MobileBlockActionsMenu } from "@/ui/editor/mobile-block-menu.client";
import styles from "@/ui/editor/editor.module.css";

let root: Root;
let container: HTMLDivElement;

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

function mountMobileEditor(editor: VeyloEditor) {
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
          createElement(CompactFormattingToolbarController),
        ),
      ),
    );
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});

async function openOverflowMenu() {
  const button = page.getByRole("button", { name: "ブロック操作・その他の装飾" });
  await expect.element(button).toBeVisible();
  await userEvent.click(button);
  await expect.element(page.getByRole("menu")).toBeVisible();
}

async function withCompactViewport(run: (editor: VeyloEditor) => Promise<void>) {
  const prevW = window.innerWidth;
  const prevH = window.innerHeight;
  await page.viewport(390, 844);
  const doc = new Y.Doc();
  const editor = createCollaborativeEditor(doc);
  try {
    mountMobileEditor(editor);
    await run(editor);
  } finally {
    doc.destroy();
    await page.viewport(prevW, prevH);
  }
}

it("drives dock controls, inline formatting, alignment, and text colors on compact viewports", async () => {
  await withCompactViewport(async (editor) => {
    const first = editor.document[0];
    editor.updateBlock(first, { content: "1番目" });
    const [second] = editor.insertBlocks([{ type: "paragraph", content: "2番目" }], first, "after");
    await Promise.resolve();
    yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager.clear();
    editor.setTextCursorPosition(first);
    editor.focus();

    const dock = page.getByTestId("compact-editor-dock");
    await expect.element(dock).toBeVisible();

    await userEvent.click(dock.getByRole("button", { name: "チェックリスト" }));
    await expect.poll(() => editor.document[0]?.type).toBe("checkListItem");
    await userEvent.click(dock.getByRole("button", { name: "元に戻す" }));
    await expect.poll(() => editor.document[0]?.type).toBe("paragraph");
    await userEvent.click(dock.getByRole("button", { name: "やり直す" }));
    await expect.poll(() => editor.document[0]?.type).toBe("checkListItem");
    editor.setTextCursorPosition(editor.document[0]);
    editor.focus();
    await userEvent.click(dock.getByRole("button", { name: "チェックリスト" }));
    await expect.poll(() => editor.document[0]?.type).toBe("paragraph");

    await userEvent.click(dock.getByRole("button", { name: ja.side_menu.add_block_label }));
    await expect.poll(() => getEditorInsertMenuState(editor).kind).toBe("commands");
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => getEditorInsertMenuState(editor).kind).toBe("closed");

    editor.setTextCursorPosition(second);
    editor.focus();
    await openOverflowMenu();
    await userEvent.click(
      page.getByRole("menuitem", { name: ja.formatting_toolbar.italic.tooltip }),
    );
    await expect.poll(() => editor.getActiveStyles().italic).toBe(true);

    await openOverflowMenu();
    await userEvent.click(
      page.getByRole("menuitem", { name: ja.formatting_toolbar.underline.tooltip }),
    );
    await expect.poll(() => editor.getActiveStyles().underline).toBe(true);

    await openOverflowMenu();
    await userEvent.click(
      page.getByRole("menuitem", { name: ja.formatting_toolbar.strike.tooltip }),
    );
    await expect.poll(() => editor.getActiveStyles().strike).toBe(true);

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: ja.formatting_toolbar.code.tooltip }));
    await expect.poll(() => editor.getActiveStyles().code).toBe(true);

    await openOverflowMenu();
    await userEvent.click(
      page.getByRole("menuitem", { name: ja.formatting_toolbar.align_center.tooltip }),
    );
    await expect.poll(() => editor.document[1]?.props).toMatchObject({ textAlignment: "center" });

    await openOverflowMenu();
    await userEvent.click(
      page.getByRole("menuitem", { name: ja.formatting_toolbar.align_right.tooltip }),
    );
    await expect.poll(() => editor.document[1]?.props).toMatchObject({ textAlignment: "right" });

    await openOverflowMenu();
    await userEvent.click(
      page.getByRole("menuitem", { name: ja.formatting_toolbar.align_left.tooltip }),
    );
    await expect.poll(() => editor.document[1]?.props).toMatchObject({ textAlignment: "left" });

    await openOverflowMenu();
    await userEvent.click(
      page.getByRole("menuitem", { name: ja.formatting_toolbar.colors.tooltip }),
    );
    await userEvent.click(
      page
        .getByRole("menuitem", {
          name: `${ja.color_picker.text_title}: ${ja.color_picker.colors.blue}`,
        })
        .first(),
    );
    await expect.poll(() => editor.getActiveStyles().textColor).toBe("blue");
  });
});

it("drives block turn-into, colors, indent, reorder, duplicate, delete, and selection toolbar on compact viewports", async () => {
  await withCompactViewport(async (editor) => {
    const first = editor.document[0];
    editor.updateBlock(first, { content: "1番目" });
    const [second] = editor.insertBlocks([{ type: "paragraph", content: "2番目" }], first, "after");
    editor.setTextCursorPosition(second);
    editor.focus();

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "種類を変更" }));
    await userEvent.click(page.getByRole("menuitem", { name: "見出し 2" }));
    await expect.poll(() => editor.document[1]?.type).toBe("heading");

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: ja.drag_handle.colors_menuitem }));
    await userEvent.click(
      page
        .getByRole("menuitem", {
          name: `${ja.color_picker.background_title}: ${ja.color_picker.colors.blue}`,
        })
        .first(),
    );
    await expect.poll(() => editor.document[1]?.props).toMatchObject({ backgroundColor: "blue" });

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: ja.formatting_toolbar.nest.tooltip }));
    await expect.poll(() => editor.document).toHaveLength(1);

    await openOverflowMenu();
    await userEvent.click(
      page.getByRole("menuitem", { name: ja.formatting_toolbar.unnest.tooltip }),
    );
    await expect.poll(() => editor.document).toHaveLength(2);

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "上へ移動" }));
    await expect.poll(() => editor.document[0]?.id).toBe(second.id);
    expect(editor.getTextCursorPosition().block.id).toBe(second.id);

    await openOverflowMenu();
    const moveDownItem = page.getByRole("menuitem", { name: "下へ移動" });
    await userEvent.click(moveDownItem);
    await expect.poll(() => editor.document[1]?.id).toBe(second.id);

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "複製" }));
    await expect.poll(() => editor.document).toHaveLength(3);

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: ja.drag_handle.delete_menuitem }));
    await expect.poll(() => editor.document).toHaveLength(2);

    const firstParagraph = container.querySelector(".bn-editor .bn-block-content p");
    const textNode = firstParagraph?.firstChild;
    if (!textNode) throw new Error("Missing paragraph text node");
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, Math.min(2, textNode.textContent?.length ?? 0));
    const selection = window.getSelection();
    if (!selection) throw new Error("Missing window selection");
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    editor.focus();
    await expect.poll(() => container.querySelector(".bn-formatting-toolbar") !== null).toBe(true);
  });
});

it("resizes image blocks via the compact media width submenu", async () => {
  await withCompactViewport(async (editor) => {
    const first = editor.document[0];
    const [image] = editor.insertBlocks(
      [
        {
          type: "image",
          props: { url: "https://example.com/sample.png", name: "sample.png", previewWidth: 400 },
        },
      ],
      first,
      "after",
    );
    editor.setTextCursorPosition(image);
    editor.focus();

    const containerWidth = editor.domElement?.firstElementChild?.clientWidth ?? 640;
    const expectedHalf = Math.max(64, Math.round(containerWidth * 0.5));
    const expectedFull = Math.max(64, Math.round(containerWidth * 1));

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "表示幅" }));
    await userEvent.click(page.getByRole("menuitem", { name: "小 (50%)" }));
    await expect
      .poll(() => {
        const current = editor.getBlock(image.id);
        return current?.type === "image" ? current.props.previewWidth : undefined;
      })
      .toBe(expectedHalf);

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "表示幅" }));
    await userEvent.click(page.getByRole("menuitem", { name: "全幅 (100%)" }));
    await expect
      .poll(() => {
        const current = editor.getBlock(image.id);
        return current?.type === "image" ? current.props.previewWidth : undefined;
      })
      .toBe(expectedFull);
  });
});

it("switches callout variants via the compact callout submenu", async () => {
  await withCompactViewport(async (editor) => {
    const first = editor.document[0];
    const [callout] = editor.insertBlocks(
      [{ type: "callout", props: { variant: "info" }, content: "メモ" }],
      first,
      "after",
    );
    editor.setTextCursorPosition(callout);
    editor.focus();

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "コールアウトの種類" }));
    await userEvent.click(page.getByRole("menuitem", { name: CALLOUT_VARIANT_META.warning.label }));
    await expect
      .poll(() => {
        const current = editor.getBlock(callout.id);
        return current?.type === "callout" ? current.props.variant : undefined;
      })
      .toBe("warning");
  });
});

it("moves focus into MobileBlockActionsMenu on keyboard activation and preserves editor focus on mobile pointer tap", async () => {
  await withCompactViewport(async (editor) => {
    const first = editor.document[0];
    editor.updateBlock(first, { content: "キーボード操作" });
    editor.setTextCursorPosition(first);
    editor.focus();

    const trigger = page.getByRole("button", { name: "ブロック操作・その他の装飾" });
    await expect.element(trigger).toBeVisible();
    trigger.element().focus();
    await userEvent.keyboard("{Enter}");
    const menu = page.getByRole("menu");
    await expect.element(menu).toBeVisible();
    await expect.poll(() => menu.element().contains(document.activeElement)).toBe(true);
    const firstFocused = document.activeElement;
    await userEvent.keyboard("{ArrowDown}");
    await expect
      .poll(
        () =>
          menu.element().contains(document.activeElement) &&
          document.activeElement !== firstFocused,
      )
      .toBe(true);
    await userEvent.keyboard("{Escape}");
    await expect.element(menu).not.toBeInTheDocument();
  });

  // In soft-keyboard mobile UIMode, pointer tap keeps focus in editor while Enter focuses the menu.
  const doc = new Y.Doc();
  const editor = createCollaborativeEditor(doc);
  try {
    flushSync(() => {
      root.render(
        createElement(
          ComponentsContext.Provider,
          { value: editorComponents },
          createElement(
            UIModeContext.Provider,
            { value: "mobile" },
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
              createElement(
                FormattingToolbar,
                null,
                createElement(MobileBlockActionsMenu, { showFormatting: true }),
              ),
            ),
          ),
        ),
      );
    });
    editor.updateBlock(editor.document[0], { content: "タッチ操作" });
    editor.setTextCursorPosition(editor.document[0]);
    editor.focus();

    const trigger = page.getByRole("button", { name: "ブロック操作・その他の装飾" });
    await userEvent.click(trigger);
    const menu = page.getByRole("menu");
    await expect.element(menu).toBeVisible();
    expect(menu.element().contains(document.activeElement)).toBe(false);
    await userEvent.click(trigger);
    await expect.element(menu).not.toBeInTheDocument();

    trigger.element().focus();
    await expect.element(trigger).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(menu).toBeVisible();
    await expect.poll(() => menu.element().contains(document.activeElement)).toBe(true);
  } finally {
    doc.destroy();
  }
});
