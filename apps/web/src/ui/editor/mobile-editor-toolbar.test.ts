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
import { afterEach, assert, beforeEach, expect, it, onTestFinished } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { yUndoPluginKey } from "y-prosemirror";
import * as Y from "yjs";
import { CALLOUT_VARIANT_META } from "@/application/pages/editor-block-models";
import { EDITOR_TABLE_OPTIONS } from "@/application/pages/table-utils";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import { getEditorInsertMenuState, type VeyloEditor } from "@/ui/editor/editor-commands.client";
import { editorComponents } from "@/ui/editor/editor-components.client";
import { EditorInsertMenuController } from "@/ui/editor/editor-insert-menu.client";
import { EditorSlashMenuController } from "@/ui/editor/editor-slash-menu.client";
import { setEditorTextSelection } from "@/ui/editor/editor-table-context.client";
import { CompactFormattingToolbarController } from "@/ui/editor/editor-toolbar.client";
import { MobileBlockActionsMenu } from "@/ui/editor/mobile-block-menu.client";
import mobileStyles from "@/ui/editor/editor-mobile.module.css";
import themeStyles from "@/ui/editor/editor-theme.module.css";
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
      tables: EDITOR_TABLE_OPTIONS,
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

function selectFirstParagraphText() {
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
}

function getEditorContainerWidth(editor: VeyloEditor) {
  return editor.domElement?.firstElementChild?.clientWidth ?? 640;
}

function getImagePreviewWidth(editor: VeyloEditor, blockId: string) {
  const current = editor.getBlock(blockId);
  return current?.type === "image" ? current.props.previewWidth : undefined;
}

function getCalloutVariant(editor: VeyloEditor, blockId: string) {
  const current = editor.getBlock(blockId);
  return current?.type === "callout" ? current.props.variant : undefined;
}

function getFirstTableCellColor(editor: VeyloEditor, key: "textColor" | "backgroundColor") {
  const cell = getTableBlock(editor).content.rows[0]?.cells[0];
  return typeof cell === "object" && "props" in cell ? cell.props[key] : undefined;
}

function stubClipboardWriteText(writeText: (text: string) => Promise<void>) {
  const originalDescriptor = Object.getOwnPropertyDescriptor(navigator.clipboard, "writeText");
  Object.defineProperty(navigator.clipboard, "writeText", {
    configurable: true,
    value: writeText,
  });
  onTestFinished(() => {
    if (originalDescriptor) {
      Object.defineProperty(navigator.clipboard, "writeText", originalDescriptor);
    }
  });
}

function hasMovedFocusInsideMenu(menuEl: Element, previousFocused: Element | null) {
  return menuEl.contains(document.activeElement) && document.activeElement !== previousFocused;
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

    selectFirstParagraphText();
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

    const containerWidth = getEditorContainerWidth(editor);
    const expectedHalf = Math.max(64, Math.round(containerWidth * 0.5));
    const expectedFull = Math.max(64, Math.round(containerWidth * 1));

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "表示幅" }));
    await userEvent.click(page.getByRole("menuitem", { name: "小（50%）" }));
    await expect.poll(() => getImagePreviewWidth(editor, image.id)).toBe(expectedHalf);

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "表示幅" }));
    await userEvent.click(page.getByRole("menuitem", { name: "全幅（100%）" }));
    await expect.poll(() => getImagePreviewWidth(editor, image.id)).toBe(expectedFull);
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
    await expect.poll(() => getCalloutVariant(editor, callout.id)).toBe("warning");
  });
});

function focusFirstTableCell(editor: VeyloEditor) {
  const cell = container.querySelector(".bn-editor td, .bn-editor th");
  if (!cell) throw new Error("Missing table cell");
  const paragraph = cell.querySelector("p") ?? cell;
  const pos = editor.prosemirrorView.posAtDOM(paragraph, 0);
  setEditorTextSelection(editor, pos);
  editor.focus();
}

function getTableBlock(editor: VeyloEditor) {
  const block = editor.document.find((item) => item.type === "table");
  if (!block) throw new Error("Missing table block");
  return block;
}

it("drives compact table dock quick actions and row/column menu operations", async () => {
  await withCompactViewport(async (editor) => {
    editor.replaceBlocks(editor.document, [
      {
        id: "tbl-ops",
        type: "table",
        content: {
          type: "tableContent",
          columnWidths: [140, 140],
          rows: [{ cells: ["A1", "B1"] }, { cells: ["A2", "B2"] }],
        },
      },
    ]);
    focusFirstTableCell(editor);

    const dock = page.getByTestId("compact-editor-dock");
    await expect.element(dock).toBeVisible();
    await userEvent.click(dock.getByRole("button", { name: "下に行を追加" }));
    await expect.poll(() => getTableBlock(editor).content.rows.length).toBe(3);

    await page.viewport(560, 844);
    await expect.element(dock.getByRole("button", { name: "右に列を追加" })).toBeVisible();
    await userEvent.click(dock.getByRole("button", { name: "右に列を追加" }));
    await expect.poll(() => getTableBlock(editor).content.rows[0]?.cells.length).toBe(3);

    await page.viewport(390, 844);
    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: ja.table_handle.add_above_menuitem }));
    await expect.poll(() => getTableBlock(editor).content.rows.length).toBe(4);

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: ja.table_handle.add_below_menuitem }));
    await expect.poll(() => getTableBlock(editor).content.rows.length).toBe(5);

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "行を下へ移動" }));
    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "行を上へ移動" }));
    await openOverflowMenu();
    await userEvent.click(
      page.getByRole("menuitem", { name: ja.table_handle.delete_row_menuitem }),
    );
    await expect.poll(() => getTableBlock(editor).content.rows.length).toBe(4);

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: ja.table_handle.add_left_menuitem }));
    await expect.poll(() => getTableBlock(editor).content.rows[0]?.cells.length).toBe(4);

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: ja.table_handle.add_right_menuitem }));
    await expect.poll(() => getTableBlock(editor).content.rows[0]?.cells.length).toBe(5);

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "列を右へ移動" }));
    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "列を左へ移動" }));
    await openOverflowMenu();
    await userEvent.click(
      page.getByRole("menuitem", { name: ja.table_handle.delete_column_menuitem }),
    );
    await expect.poll(() => getTableBlock(editor).content.rows[0]?.cells.length).toBe(4);
  });
});

it("drives mobile table header, merge/split, color, width reset, and TSV copy actions", async () => {
  const copied: string[] = [];
  stubClipboardWriteText(async (text: string) => {
    copied.push(text);
  });
  await withCompactViewport(async (editor) => {
    editor.replaceBlocks(editor.document, [
      {
        id: "tbl-meta",
        type: "table",
        content: {
          type: "tableContent",
          columnWidths: [140, 140],
          rows: [{ cells: ["A1", "B1"] }, { cells: ["A2", "B2"] }],
        },
      },
    ]);
    focusFirstTableCell(editor);

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: ja.drag_handle.header_row_menuitem }));
    await expect.poll(() => getTableBlock(editor).content.headerRows).toBe(1);

    await openOverflowMenu();
    await userEvent.click(
      page.getByRole("menuitem", { name: ja.drag_handle.header_column_menuitem }),
    );
    await expect.poll(() => getTableBlock(editor).content.headerCols).toBe(1);

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "右のセルと結合" }));
    await expect
      .poll(() => container.querySelector('th[colspan="2"], td[colspan="2"]'))
      .not.toBeNull();

    await openOverflowMenu();
    await userEvent.click(
      page.getByRole("menuitem", { name: ja.table_handle.split_cell_menuitem }),
    );
    await expect.poll(() => container.querySelector('[colspan="2"]')).toBeNull();

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "下のセルと結合" }));
    await expect.poll(() => container.querySelector('[rowspan="2"]')).not.toBeNull();

    await openOverflowMenu();
    await userEvent.click(
      page.getByRole("menuitem", { name: ja.table_handle.split_cell_menuitem }),
    );
    await expect.poll(() => container.querySelector('[rowspan="2"]')).toBeNull();

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "セルの色" }));
    await userEvent.click(
      page
        .getByRole("menuitem", {
          name: `${ja.color_picker.text_title}: ${ja.color_picker.colors.blue}`,
        })
        .first(),
    );
    await expect.poll(() => getFirstTableCellColor(editor, "textColor")).toBe("blue");

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "列幅を均等化" }));
    await expect
      .poll(() => getTableBlock(editor).content.columnWidths.every((w) => w === undefined))
      .toBe(true);
    await openOverflowMenu();
    await expect
      .element(page.getByRole("menuitem", { name: "列幅を均等化" }))
      .not.toBeInTheDocument();
    await userEvent.click(page.getByRole("menuitem", { name: "セルの色" }));
    await userEvent.click(
      page
        .getByRole("menuitem", {
          name: `${ja.color_picker.background_title}: ${ja.color_picker.colors.yellow}`,
        })
        .first(),
    );
    await expect.poll(() => getFirstTableCellColor(editor, "backgroundColor")).toBe("yellow");

    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "表をコピー（TSV）" }));
    await expect.poll(() => copied.length).toBe(1);
    expect(copied[0]).toBe('"A1\nB1\nA2"\t\n\tB2');
    await expect
      .poll(() => container.querySelector("[data-table-copy-status]")?.textContent)
      .toBe("表をTSV形式でコピーしました");
    const copyOutput = container.querySelector<HTMLElement>("[data-table-copy-status]");
    assert(copyOutput);
    expect(copyOutput.className).toBe(mobileStyles.copyStatusToast);
    expect(getComputedStyle(copyOutput).position).toBe("fixed");

    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: async () => {
        throw new Error("clipboard denied");
      },
    });
    await openOverflowMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "表をコピー（TSV）" }));
    await expect
      .poll(() => container.querySelector("[data-table-copy-status]")?.textContent)
      .toBe("表をコピーできませんでした");
    expect(copyOutput.className).toBe(mobileStyles.copyStatusToast);
    expect(getComputedStyle(copyOutput).position).toBe("fixed");
    await expect
      .poll(() => container.querySelector("[data-table-copy-status]")?.textContent, {
        timeout: 3000,
      })
      .toBe("");
    expect(copyOutput.className).toBe(themeStyles.srOnly);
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
    await expect.poll(() => hasMovedFocusInsideMenu(menu.element(), firstFocused)).toBe(true);
    await userEvent.keyboard("{Escape}");
    await expect.element(menu).not.toBeInTheDocument();
  });

  // In soft-keyboard mobile UIMode, pointer tap keeps focus in editor while Enter focuses the menu.
  const doc = new Y.Doc();
  onTestFinished(() => doc.destroy());
  const editor = createCollaborativeEditor(doc);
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
});
