import { BlockNoteEditor } from "@blocknote/core";
import { TableHandlesExtension } from "@blocknote/core/extensions";
import { ja } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import { BlockNoteViewRaw, ComponentsContext, TableHandlesController } from "@blocknote/react";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { assert, describe, expect, it, onTestFinished } from "vite-plus/test";
import { page, userEvent, type Locator } from "vite-plus/test/browser";
import * as Y from "yjs";
import { editorSchema } from "@/application/pages/editor-schema.client";
import { EDITOR_TABLE_OPTIONS, normalizeTableContent } from "@/application/pages/table-utils";
import { editorComponents } from "@/ui/editor/editor-components.client";
import { EditorTableCellHandle, EditorTableHandle } from "@/ui/editor/editor-controllers.client";
import {
  buildTableRowHandleContext,
  getTableCursorContext,
  mergeTableNeighbor,
  mergeTableSelection,
} from "@/ui/editor/editor-table-actions.client";
import {
  requireTableBlock,
  tableGrid,
  focusCellDom,
  registerTableHooks,
  container,
} from "./editor-table.fixture";
import styles from "@/ui/editor/editor.module.css";

registerTableHooks();

const waitMenusClosed = async () => {
  await expect.poll(() => document.querySelectorAll('[role="menu"]').length).toBe(0);
};

async function mountDesktopHandlesEditor() {
  const prevW = window.innerWidth;
  const prevH = window.innerHeight;
  await page.viewport(1280, 900);
  const doc = new Y.Doc();
  const editor = BlockNoteEditor.create(
    withCollaboration({
      schema: editorSchema,
      tables: EDITOR_TABLE_OPTIONS,
      dictionary: ja,
      collaboration: {
        fragment: doc.getXmlFragment("body"),
        user: { name: "tester", color: "#2563eb" },
      },
    }),
  );
  const root = createRoot(container);
  container.style.padding = "48px";
  onTestFinished(async () => {
    editor.getExtension(TableHandlesExtension)?.unfreezeHandles();
    flushSync(() => root.unmount());
    doc.destroy();
    await page.viewport(prevW, prevH);
  });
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
          createElement(TableHandlesController, {
            tableHandle: EditorTableHandle,
            tableCellHandle: EditorTableCellHandle,
          }),
        ),
      ),
    );
  });
  return editor;
}

async function openDesktopRowMenu(rowHandle: Locator, rowIndex = 0) {
  await waitMenusClosed();
  const cell = container.querySelectorAll("tr")[rowIndex]?.querySelector("td, th");
  if (!cell) throw new Error(`Missing row ${rowIndex} cell`);
  await userEvent.hover(page.elementLocator(cell));
  await expect.element(rowHandle).toBeVisible();
  await userEvent.click(rowHandle);
}

async function openDesktopColMenu(colHandle: Locator, colIndex = 0, rowIndex = 0) {
  await waitMenusClosed();
  const rows = Array.from(container.querySelectorAll("tr"));
  const targetRow = rows.at(rowIndex) ?? rows.at(0);
  const cell = targetRow ? Array.from(targetRow.querySelectorAll("td, th")).at(colIndex) : null;
  if (!cell) throw new Error(`Missing column ${colIndex} cell`);
  await userEvent.hover(page.elementLocator(cell));
  await expect.element(colHandle).toBeVisible();
  await userEvent.click(colHandle);
}

async function openDesktopCellMenu() {
  await waitMenusClosed();
  await userEvent.hover(page.elementLocator(container.querySelectorAll("td, th")[0]));
  await expect.poll(() => container.querySelector(".bn-table-cell-handle") !== null).toBe(true);
  const cellHandle = container.querySelector(".bn-table-cell-handle");
  if (!cellHandle) throw new Error("Missing table cell handle");
  await userEvent.click(page.elementLocator(cellHandle));
}

function hasClearedColumnWidths(editor: typeof editorSchema.BlockNoteEditor, blockId: string) {
  const blk = editor.getBlock(blockId);
  return (
    blk?.type === "table" &&
    normalizeTableContent(blk.content).columnWidths.every((w) => w === undefined)
  );
}

async function openForcedRowMenu(
  editor: typeof editorSchema.BlockNoteEditor,
  handles: ReturnType<ReturnType<typeof TableHandlesExtension>>,
  rowHandle: Locator,
  rowIndex: number,
) {
  await waitMenusClosed();
  const block = requireTableBlock(editor, "t-row-menu");
  const tbody = container.querySelector("tbody");
  if (!tbody) throw new Error("Missing table tbody");
  const rect = tbody.getBoundingClientRect();
  const widgetContainer =
    container.querySelector<HTMLElement>(".table-widgets-container") ?? undefined;
  handles.freezeHandles();
  handles.store.setState({
    show: true,
    showAddOrRemoveRowsButton: false,
    showAddOrRemoveColumnsButton: false,
    referencePosCell: rect,
    referencePosTable: rect,
    block,
    rowIndex,
    colIndex: undefined,
    draggingState: undefined,
    widgetContainer,
  });
  await expect.poll(() => handles.store.state?.rowIndex).toBe(rowIndex);
  await expect.element(rowHandle).toBeVisible();
  await userEvent.click(rowHandle);
}

function getRow0BackgroundColors(editor: typeof editorSchema.BlockNoteEditor, blockId: string) {
  const blk = editor.getBlock(blockId);
  if (blk?.type !== "table") return [];
  return normalizeTableContent(blk.content).rows[0].cells.map((c) => c.props.backgroundColor);
}

function getRowSpanSummary(editor: typeof editorSchema.BlockNoteEditor, blockId: string) {
  const blk = editor.getBlock(blockId);
  if (blk?.type !== "table") return null;
  const norm = normalizeTableContent(blk.content);
  return {
    rows: norm.rows.length,
    insertedCells: norm.rows[1]?.cells.length,
    spans: norm.rows[0]?.cells.map((c) => c.props.rowspan),
  };
}

function getDeletedRowSpanSummary(editor: typeof editorSchema.BlockNoteEditor, blockId: string) {
  const blk = editor.getBlock(blockId);
  if (blk?.type !== "table") return null;
  const norm = normalizeTableContent(blk.content);
  return {
    rows: norm.rows.length,
    spans: norm.rows[0]?.cells.map((c) => c.props.rowspan),
  };
}

describe("table editing integration", () => {
  it("drives desktop table row, column, and cell handle menus", async () => {
    const editor = await mountDesktopHandlesEditor();
    editor.replaceBlocks(editor.document, [
      {
        id: "t-desk",
        type: "table",
        content: {
          type: "tableContent",
          columnWidths: [140, 140],
          rows: [{ cells: ["A1", "B1"] }, { cells: ["A2", "B2"] }],
        },
      },
    ]);

    const firstCell = page.elementLocator(container.querySelectorAll("td")[0]);
    await userEvent.hover(firstCell);
    const rowHandle = page.getByRole("button", { name: "行を操作", exact: true });
    const colHandle = page.getByRole("button", { name: "列を操作", exact: true });
    await expect.element(rowHandle).toBeVisible();
    await expect.element(colHandle).toBeVisible();

    // Row handle menu
    await openDesktopRowMenu(rowHandle, 0);
    await userEvent.click(page.getByRole("menuitem", { name: ja.table_handle.add_below_menuitem }));
    await expect.poll(() => tableGrid(editor, "t-desk").length).toBe(3);

    await openDesktopRowMenu(rowHandle, 0);
    await userEvent.click(page.getByRole("menuitem", { name: ja.table_handle.add_above_menuitem }));
    await expect.poll(() => tableGrid(editor, "t-desk").length).toBe(4);

    await openDesktopRowMenu(rowHandle, 0);
    await userEvent.click(page.getByRole("menuitem", { name: "行を下へ移動" }));
    await openDesktopRowMenu(rowHandle, 1);
    await userEvent.click(page.getByRole("menuitem", { name: "行を上へ移動" }));
    await openDesktopRowMenu(rowHandle, 0);
    await userEvent.click(page.getByRole("menuitem", { name: ja.drag_handle.header_row_menuitem }));
    await openDesktopRowMenu(rowHandle, 0);
    await userEvent.click(page.getByRole("menuitem", { name: ja.drag_handle.colors_menuitem }));
    await userEvent.click(
      page
        .getByRole("menuitem", {
          name: `${ja.color_picker.text_title}: ${ja.color_picker.colors.blue}`,
        })
        .first(),
    );
    await openDesktopRowMenu(rowHandle, 0);
    await userEvent.click(page.getByRole("menuitem", { name: ja.drag_handle.colors_menuitem }));
    await userEvent.click(
      page
        .getByRole("menuitem", {
          name: `${ja.color_picker.background_title}: ${ja.color_picker.colors.yellow}`,
        })
        .first(),
    );
    await openDesktopRowMenu(rowHandle, 0);
    await userEvent.click(
      page.getByRole("menuitem", { name: ja.table_handle.delete_row_menuitem }),
    );
    await expect.poll(() => tableGrid(editor, "t-desk").length).toBe(3);

    // Column handle menu — default rowIndex = 0 verifies row 0 hover exposes the column handle
    await openDesktopColMenu(colHandle, 0);
    await userEvent.click(page.getByRole("menuitem", { name: "列幅を均等化" }));
    await expect.poll(() => hasClearedColumnWidths(editor, "t-desk")).toBe(true);

    await openDesktopColMenu(colHandle, 0);
    await expect
      .element(page.getByRole("menuitem", { name: "列幅を均等化" }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("menuitem", { name: "列を左へ移動" }))
      .toHaveAttribute("aria-disabled", "true");
    await userEvent.click(page.getByRole("menuitem", { name: ja.drag_handle.colors_menuitem }));
    await userEvent.click(
      page
        .getByRole("menuitem", {
          name: `${ja.color_picker.background_title}: ${ja.color_picker.colors.blue}`,
        })
        .first(),
    );

    await openDesktopColMenu(colHandle, 0);
    await userEvent.click(page.getByRole("menuitem", { name: ja.table_handle.add_right_menuitem }));
    await expect.poll(() => tableGrid(editor, "t-desk")[0]?.length).toBe(3);
    await openDesktopColMenu(colHandle, 0);
    await userEvent.click(page.getByRole("menuitem", { name: ja.table_handle.add_left_menuitem }));
    await expect.poll(() => tableGrid(editor, "t-desk")[0]?.length).toBe(4);
    await openDesktopColMenu(colHandle, 0);
    await userEvent.click(page.getByRole("menuitem", { name: "列を右へ移動" }));
    await openDesktopColMenu(colHandle, 1);
    await userEvent.click(page.getByRole("menuitem", { name: "列を左へ移動" }));
    await openDesktopColMenu(colHandle, 0);
    await userEvent.click(
      page.getByRole("menuitem", { name: ja.drag_handle.header_column_menuitem }),
    );
    await openDesktopColMenu(colHandle, 0);
    await userEvent.click(
      page.getByRole("menuitem", { name: ja.table_handle.delete_column_menuitem }),
    );
    await expect.poll(() => tableGrid(editor, "t-desk")[0]?.length).toBe(3);

    // Cell handle menu
    await openDesktopCellMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "右のセルと結合" }));
    await expect.poll(() => container.querySelector('[colspan="2"]')).not.toBeNull();
    await openDesktopCellMenu();
    await userEvent.click(
      page.getByRole("menuitem", { name: ja.table_handle.split_cell_menuitem }),
    );
    await expect.poll(() => container.querySelector('[colspan="2"]')).toBeNull();
    await openDesktopCellMenu();
    await userEvent.click(page.getByRole("menuitem", { name: "下のセルと結合" }));
    await expect.poll(() => container.querySelector('[rowspan="2"]')).not.toBeNull();
    await openDesktopCellMenu();
    await userEvent.click(
      page.getByRole("menuitem", { name: ja.table_handle.split_cell_menuitem }),
    );
    await expect.poll(() => container.querySelector('[rowspan="2"]')).toBeNull();

    // Real spy-free multi-cell CellSelection via Shift+Click across two adjacent cells
    const dragCells = Array.from(container.querySelectorAll("td, th"));
    const firstDragCell = dragCells.at(0);
    const secondDragCell = dragCells.at(1);
    assert(firstDragCell);
    assert(secondDragCell);
    focusCellDom(editor, firstDragCell);
    await userEvent.click(page.elementLocator(secondDragCell), { modifiers: ["Shift"] });
    await expect.poll(() => getTableCursorContext(editor)?.hasMultiCellSelection).toBe(true);
    expect(mergeTableSelection(editor)).toBe(true);
    await expect.poll(() => container.querySelector('[colspan="2"]')).not.toBeNull();
  });

  it("renders and operates the desktop row handle menu on a fully rowspanned row", async () => {
    const editor = await mountDesktopHandlesEditor();
    editor.replaceBlocks(editor.document, [
      {
        id: "t-row-menu",
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: ["A1", "B1"] }, { cells: ["A2", "B2"] }],
        },
      },
    ]);
    expect(
      mergeTableNeighbor(editor, "down", { blockId: "t-row-menu", rowIndex: 0, colIndex: 0 }),
    ).toBe(true);
    expect(
      mergeTableNeighbor(editor, "down", { blockId: "t-row-menu", rowIndex: 0, colIndex: 1 }),
    ).toBe(true);

    const initialBlock = requireTableBlock(editor, "t-row-menu");
    expect(buildTableRowHandleContext("t-row-menu", initialBlock.content, -1)).toBeNull();
    expect(buildTableRowHandleContext("t-row-menu", initialBlock.content, 99)).toBeNull();
    expect(buildTableRowHandleContext("t-row-menu", initialBlock.content, 1)).toMatchObject({
      blockId: "t-row-menu",
      rowIndex: 1,
      canDeleteRow: true,
      textColor: "default",
      backgroundColor: "default",
    });

    const handles = editor.getExtension(TableHandlesExtension);
    assert(handles);
    const rowHandle = page.getByRole("button", { name: "行を操作", exact: true });

    await openForcedRowMenu(editor, handles, rowHandle, 1);
    await expect
      .element(page.getByRole("menuitem", { name: ja.table_handle.add_above_menuitem }))
      .toBeVisible();
    await expect
      .element(page.getByRole("menuitem", { name: ja.table_handle.delete_row_menuitem }))
      .toBeVisible();
    await userEvent.click(page.getByRole("menuitem", { name: ja.drag_handle.colors_menuitem }));
    await userEvent.click(
      page
        .getByRole("menuitem", {
          name: `${ja.color_picker.background_title}: ${ja.color_picker.colors.blue}`,
        })
        .first(),
    );
    await expect
      .poll(() => getRow0BackgroundColors(editor, "t-row-menu"))
      .toStrictEqual(["blue", "blue"]);

    await openForcedRowMenu(editor, handles, rowHandle, 1);
    await userEvent.click(page.getByRole("menuitem", { name: ja.table_handle.add_above_menuitem }));
    await expect
      .poll(() => getRowSpanSummary(editor, "t-row-menu"))
      .toStrictEqual({ rows: 3, insertedCells: 0, spans: [3, 3] });

    await openForcedRowMenu(editor, handles, rowHandle, 1);
    await userEvent.click(
      page.getByRole("menuitem", { name: ja.table_handle.delete_row_menuitem }),
    );
    await expect
      .poll(() => getDeletedRowSpanSummary(editor, "t-row-menu"))
      .toStrictEqual({ rows: 2, spans: [2, 2] });
  });
});
