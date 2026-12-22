import { BlockNoteEditor } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { yUndoPluginKey } from "y-prosemirror";
import * as Y from "yjs";
import { editorSchema } from "@/application/pages/editor-schema.client";
import {
  loadPage,
  prepareBody,
  readPage,
  snapshotPage,
} from "@/application/pages/page-crdt.client";
import { extractTableTextGrid } from "@/application/pages/table-tsv";
import { EDITOR_TABLE_OPTIONS, normalizeTableContent } from "@/application/pages/table-utils";
import { getEditorHistoryState } from "@/ui/editor/editor-block-actions.client";
import {
  addTableColumn,
  addTableRow,
  deleteTableColumn,
  deleteTableRow,
  getTableBlockContext,
  getTableCursorContext,
  mergeTableNeighbor,
  moveTableColumn,
  moveTableRow,
  setTableCellColor,
  splitActiveTableCell,
  toggleTableHeader,
} from "@/ui/editor/editor-table-actions.client";
import { setEditorTextSelection } from "@/ui/editor/editor-table-context.client";
import {
  handleEditorPaste,
  tableEnhancementsExtension,
} from "@/ui/editor/editor-table-extension.client";
import { TablePreview } from "@/ui/page-preview-blocks";
import { createItem } from "@veylo/core";

let container: HTMLDivElement;
let activeEditor: typeof editorSchema.BlockNoteEditor | undefined;
let activeDoc: Y.Doc | undefined;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  activeEditor?.unmount();
  activeEditor = undefined;
  activeDoc?.destroy();
  activeDoc = undefined;
  container.remove();
});

function mountEditor(blocks: Array<Record<string, unknown>>) {
  const doc = new Y.Doc();
  const editor = BlockNoteEditor.create(
    withCollaboration({
      schema: editorSchema,
      tables: EDITOR_TABLE_OPTIONS,
      extensions: [tableEnhancementsExtension],
      pasteHandler: handleEditorPaste,
      collaboration: {
        fragment: doc.getXmlFragment("body"),
        user: { name: "tester", color: "#2563eb" },
      },
    }),
  );
  editor.mount(container);
  editor.replaceBlocks(editor.document, blocks);
  activeEditor = editor;
  activeDoc = doc;
  return { editor, doc };
}

function tableGrid(editor: typeof editorSchema.BlockNoteEditor, blockId: string): string[][] {
  const block = editor.getBlock(blockId);
  if (!block || block.type !== "table") throw new Error("Missing table block");
  return extractTableTextGrid(normalizeTableContent(block.content));
}

function stopUndoCapture(editor: typeof editorSchema.BlockNoteEditor) {
  yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager.stopCapturing();
}

function focusCellDom(editor: typeof editorSchema.BlockNoteEditor, cell: Element) {
  const paragraph = cell.querySelector("p") ?? cell;
  const pos = editor.prosemirrorView.posAtDOM(paragraph, 0);
  setEditorTextSelection(editor, pos);
  editor.focus();
}

describe("table editing integration", () => {
  it("performs atomic row/column add, move, delete with Undo and zero mutations on invalid ops", () => {
    const { editor, doc } = mountEditor([
      {
        id: "t1",
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: ["A1", "B1"] }, { cells: ["A2", "B2"] }],
        },
      },
    ]);

    stopUndoCapture(editor);
    expect(addTableRow(editor, "below", { blockId: "t1", rowIndex: 0 })).toBe(true);
    expect(tableGrid(editor, "t1")).toEqual([
      ["A1", "B1"],
      ["", ""],
      ["A2", "B2"],
    ]);
    editor.undo();
    expect(tableGrid(editor, "t1")).toEqual([
      ["A1", "B1"],
      ["A2", "B2"],
    ]);

    stopUndoCapture(editor);
    expect(moveTableRow(editor, "down", { blockId: "t1", rowIndex: 0 })).toBe(true);
    expect(tableGrid(editor, "t1")).toEqual([
      ["A2", "B2"],
      ["A1", "B1"],
    ]);
    editor.undo();

    stopUndoCapture(editor);

    expect(addTableColumn(editor, "right", { blockId: "t1", colIndex: 0 })).toBe(true);
    expect(tableGrid(editor, "t1")[0]).toEqual(["A1", "", "B1"]);
    expect(moveTableColumn(editor, "right", { blockId: "t1", colIndex: 0 })).toBe(true);
    expect(tableGrid(editor, "t1")[0]).toEqual(["", "A1", "B1"]);
    expect(deleteTableColumn(editor, { blockId: "t1", colIndex: 0 })).toBe(true);
    expect(tableGrid(editor, "t1")[0]).toEqual(["A1", "B1"]);
    expect(deleteTableRow(editor, { blockId: "t1", rowIndex: 1 })).toBe(true);
    expect(tableGrid(editor, "t1")).toEqual([["A1", "B1"]]);
    expect(deleteTableColumn(editor, { blockId: "t1", colIndex: 1 })).toBe(true);
    expect(tableGrid(editor, "t1")).toEqual([["A1"]]);

    let yUpdates = 0;
    const onUpdate = () => {
      yUpdates++;
    };
    doc.on("update", onUpdate);
    const historyBefore = getEditorHistoryState(editor);

    // Deleting the sole remaining row or column and moving out of bounds must be no-ops.
    expect(deleteTableRow(editor, { blockId: "t1", rowIndex: 0 })).toBe(false);
    expect(deleteTableColumn(editor, { blockId: "t1", colIndex: 0 })).toBe(false);
    expect(moveTableRow(editor, "up", { blockId: "t1", rowIndex: 0 })).toBe(false);
    expect(moveTableColumn(editor, "left", { blockId: "t1", colIndex: 0 })).toBe(false);

    doc.off("update", onUpdate);
    expect(yUpdates).toBe(0);
    expect(getEditorHistoryState(editor)).toEqual(historyBefore);
  });

  it("merges without losing text, splits cleanly, round-trips CRDT, Markdown, and TablePreview", () => {
    const { editor } = mountEditor([
      {
        id: "t2",
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: ["A1", "B1"] }, { cells: ["A2", "B2"] }],
        },
      },
    ]);

    expect(toggleTableHeader(editor, "row", "t2")).toBe(true);
    expect(toggleTableHeader(editor, "column", "t2")).toBe(true);
    expect(
      setTableCellColor(editor, {
        kind: "background",
        color: "yellow",
        scope: "cell",
        target: { blockId: "t2", rowIndex: 0, colIndex: 1 },
      }),
    ).toBe(true);
    expect(mergeTableNeighbor(editor, "right", { blockId: "t2", rowIndex: 0, colIndex: 0 })).toBe(
      true,
    );

    const mergedBlock = editor.getBlock("t2");
    expect(mergedBlock?.type).toBe("table");
    if (!mergedBlock || mergedBlock.type !== "table") return;
    const normalized = normalizeTableContent(mergedBlock.content);
    expect(normalized.headerRows).toBe(1);
    expect(normalized.headerCols).toBe(1);
    expect(normalized.rows[0].cells[0].props.colspan).toBe(2);
    expect(tableGrid(editor, "t2")[0][0]).toContain("A1");
    expect(tableGrid(editor, "t2")[0][0]).toContain("B1");

    // CRDT snapshot round-trip
    const page = loadPage({ ...createItem(), blocks: [mergedBlock] }, crypto.randomUUID());
    prepareBody(page);
    const reopened = loadPage(snapshotPage(page), page.base);
    const roundTripped = readPage(reopened).blocks[0];
    page.doc.destroy();
    reopened.doc.destroy();
    expect(roundTripped).toMatchObject({ type: "table" });

    // Markdown export contains header/text
    const markdown = editor.blocksToMarkdownLossy([mergedBlock]);
    expect(markdown).toContain("A1");
    expect(markdown).toContain("B1");

    // Viewer TablePreview renders semantic th, colSpan, and attributes
    const previewHost = document.createElement("div");
    const root = createRoot(previewHost);
    flushSync(() => {
      root.render(
        createElement(TablePreview, {
          content: mergedBlock.content,
          renderInline: (value) =>
            Array.isArray(value)
              ? value.map((item: unknown) =>
                  typeof item === "object" && item !== null && "text" in item
                    ? String(item.text)
                    : "",
                )
              : "",
        }),
      );
    });
    expect(previewHost.querySelector('th[scope="col"][colspan="2"]')).not.toBeNull();
    expect(previewHost.querySelector('th[scope="row"]')).not.toBeNull();
    root.unmount();

    // Split restores 2 columns on row 0
    expect(splitActiveTableCell(editor, { blockId: "t2", rowIndex: 0, colIndex: 0 })).toBe(true);
    expect(getTableBlockContext(editor, "t2", { row: 0, col: 0 })?.colCount).toBe(2);
    expect(tableGrid(editor, "t2")[0][0]).toContain("A1");
  });

  it("appends a row on Tab in the last cell, guards IME Enter, and pastes TSV grids", () => {
    const { editor } = mountEditor([
      {
        id: "t3",
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: ["L1", "R1"] }, { cells: ["L2", "R2"] }],
        },
      },
    ]);

    const cells = container.querySelectorAll("td");
    focusCellDom(editor, cells[cells.length - 1]);
    const lastCtx = getTableCursorContext(editor);
    expect(lastCtx?.absRow).toBe(1);
    expect(lastCtx?.absCol).toBe(1);

    // IME Enter must not move out of the table or add rows.
    const imeEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    container.dispatchEvent(imeEvent);
    expect(tableGrid(editor, "t3")).toHaveLength(2);

    // Tab at last cell appends a new row.
    const tabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    container.dispatchEvent(tabEvent);
    expect(tableGrid(editor, "t3")).toHaveLength(3);
    expect(getTableCursorContext(editor)).toMatchObject({ absRow: 2, absCol: 0 });

    // Pasting plain-text TSV expands and populates cells in one Undo step.
    stopUndoCapture(editor);
    focusCellDom(editor, container.querySelectorAll("td")[0]);
    expect(getTableCursorContext(editor)).toMatchObject({ absRow: 0, absCol: 0 });
    const transfer = new DataTransfer();
    transfer.setData("text/plain", "X1\tY1\tZ1\nX2\tY2\tZ2");
    const pasteEvent = new ClipboardEvent("paste", {
      clipboardData: transfer,
      bubbles: true,
      cancelable: true,
    });
    const handled = handleEditorPaste({
      event: pasteEvent,
      editor,
      defaultPasteHandler: () => false,
    });
    expect(handled).toBe(true);
    expect(tableGrid(editor, "t3").slice(0, 2)).toEqual([
      ["X1", "Y1", "Z1"],
      ["X2", "Y2", "Z2"],
    ]);
    editor.undo();
    expect(tableGrid(editor, "t3")[0][0]).toBe("L1");
  });
});
