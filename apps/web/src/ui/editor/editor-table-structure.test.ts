import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { assert, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import type { editorSchema } from "@/application/pages/editor-schema.client";
import {
  loadPage,
  prepareBody,
  readPage,
  snapshotPage,
} from "@/application/pages/page-crdt.client";
import { normalizeTableContent } from "@/application/pages/table-utils";
import { useVault } from "@/application/vault.client";
import { getEditorHistoryState } from "@/ui/editor/editor-block-actions.client";
import {
  addTableColumn,
  addTableRow,
  deleteTableColumn,
  deleteTableRow,
  getTableBlockContext,
  getTableCursorContext,
  mergeTableNeighbor,
  mergeTableSelection,
  moveTableColumn,
  moveTableRow,
  setTableCellColor,
  splitActiveTableCell,
  toggleTableHeader,
} from "@/ui/editor/editor-table-actions.client";
import { handleEditorPaste } from "@/ui/editor/editor-table-extension.client";
import { TablePreview } from "@/ui/page-preview-blocks";
import { createItem } from "@veylo/core";
import { isRecord } from "@veylo/shared";
import {
  mountEditor,
  requireTableBlock,
  tableGrid,
  stopUndoCapture,
  focusCellDom,
  registerTableHooks,
  container,
} from "./editor-table.fixture";

registerTableHooks();

function renderInlineText(value: unknown) {
  return Array.isArray(value)
    ? value.map((item: unknown) =>
        typeof item === "object" && item !== null && "text" in item ? String(item.text) : "",
      )
    : "";
}

function createSpannedTableRows(span: "colspan" | "rowspan") {
  const merged = { type: "tableCell", content: "Merged", props: { [span]: 2 } };
  return [
    { cells: ["A", "B", "C"] },
    { cells: span === "colspan" ? ["D", merged] : ["D", merged, "F"] },
    { cells: span === "colspan" ? ["G", "H", "I"] : ["G", "I"] },
  ];
}

function getCursorLocation(editor: typeof editorSchema.BlockNoteEditor) {
  const ctx = getTableCursorContext(editor);
  return ctx ? { blockId: ctx.blockId, row: ctx.rowIndex, col: ctx.colIndex } : null;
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
    expect(tableGrid(editor, "t1")).toStrictEqual([
      ["A1", "B1"],
      ["", ""],
      ["A2", "B2"],
    ]);
    editor.undo();
    expect(tableGrid(editor, "t1")).toStrictEqual([
      ["A1", "B1"],
      ["A2", "B2"],
    ]);

    stopUndoCapture(editor);
    expect(moveTableRow(editor, "down", { blockId: "t1", rowIndex: 0 })).toBe(true);
    expect(tableGrid(editor, "t1")).toStrictEqual([
      ["A2", "B2"],
      ["A1", "B1"],
    ]);
    editor.undo();

    stopUndoCapture(editor);

    expect(addTableColumn(editor, "right", { blockId: "t1", colIndex: 0 })).toBe(true);
    expect(tableGrid(editor, "t1")[0]).toStrictEqual(["A1", "", "B1"]);
    expect(moveTableColumn(editor, "right", { blockId: "t1", colIndex: 0 })).toBe(true);
    expect(tableGrid(editor, "t1")[0]).toStrictEqual(["", "A1", "B1"]);
    expect(deleteTableColumn(editor, { blockId: "t1", colIndex: 0 })).toBe(true);
    expect(tableGrid(editor, "t1")[0]).toStrictEqual(["A1", "B1"]);
    expect(deleteTableRow(editor, { blockId: "t1", rowIndex: 1 })).toBe(true);
    expect(tableGrid(editor, "t1")).toStrictEqual([["A1", "B1"]]);
    expect(deleteTableColumn(editor, { blockId: "t1", colIndex: 1 })).toBe(true);
    expect(tableGrid(editor, "t1")).toStrictEqual([["A1"]]);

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

    const onlyCell = { blockId: "t1", rowIndex: 0, colIndex: 0 };
    expect(mergeTableNeighbor(editor, "right", onlyCell)).toBe(false);
    expect(mergeTableNeighbor(editor, "down", onlyCell)).toBe(false);
    expect(splitActiveTableCell(editor, onlyCell)).toBe(false);

    // A stale handle may still point to the row or column that was just deleted.
    const staleRow = { ...onlyCell, rowIndex: 1 };
    const staleColumn = { ...onlyCell, colIndex: 1 };
    expect(addTableRow(editor, "above", staleRow)).toBe(false);
    expect(addTableColumn(editor, "left", staleColumn)).toBe(false);
    expect(
      setTableCellColor(editor, {
        target: staleColumn,
        scope: "column",
        kind: "text",
        color: "blue",
      }),
    ).toBe(false);
    expect(tableGrid(editor, "t1")).toStrictEqual([["A1"]]);

    doc.off("update", onUpdate);
    expect(yUpdates).toBe(0);
    expect(getEditorHistoryState(editor)).toStrictEqual(historyBefore);
  });

  it("merges without losing text, splits cleanly, round-trips CRDT, Markdown, and TablePreview", () => {
    const { editor } = mountEditor([
      {
        id: "t2",
        type: "table",
        content: {
          type: "tableContent",
          rows: [
            { cells: ["A1", "B1"] },
            {
              cells: [
                "A2",
                {
                  type: "tableCell",
                  props: { textAlignment: "right" },
                  content: [
                    {
                      type: "link",
                      href: "https://example.com/",
                      content: [{ type: "text", text: "B2", styles: { bold: true } }],
                    },
                  ],
                },
              ],
            },
          ],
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

    const mergedBlock = requireTableBlock(editor, "t2");
    const normalized = normalizeTableContent(mergedBlock.content);
    expect(normalized.headerRows).toBe(1);
    expect(normalized.headerCols).toBe(1);
    expect(normalized.rows[0].cells[0].props.colspan).toBe(2);
    expect(tableGrid(editor, "t2")[0][0]).toContain("A1");
    expect(tableGrid(editor, "t2")[0][0]).toContain("B1");

    // CRDT snapshot round-trip
    const loadedPage = loadPage({ ...createItem(), blocks: [mergedBlock] }, crypto.randomUUID());
    prepareBody(loadedPage);
    const reopened = loadPage(snapshotPage(loadedPage), loadedPage.base);
    const roundTripped = readPage(reopened).blocks[0];
    loadedPage.doc.destroy();
    reopened.doc.destroy();
    expect(roundTripped).toMatchObject({ type: "table" });
    assert(isRecord(roundTripped));
    const linkedCell = normalizeTableContent(roundTripped.content).rows[1].cells[1];
    expect(linkedCell).toMatchObject({
      props: { textAlignment: "right" },
      content: [
        {
          type: "link",
          href: "https://example.com/",
          content: [{ text: "B2", styles: { bold: true } }],
        },
      ],
    });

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
          renderInline: renderInlineText,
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

  it.for(["colspan", "rowspan"] as const)(
    "rejects a TSV paste across a %s at an offset without changing the document",
    (span) => {
      onTestFinished(() => useVault.setState({ error: "" }));
      const { editor } = mountEditor([
        {
          id: "merged",
          type: "table",
          content: {
            type: "tableContent",
            columnWidths: [100, 100, 100],
            rows: createSpannedTableRows(span),
          },
        },
      ]);
      focusCellDom(editor, container.querySelectorAll("td")[4]);
      expect(getTableCursorContext(editor)).toMatchObject({ absRow: 1, absCol: 1 });
      const before = editor.document;
      const transfer = new DataTransfer();
      transfer.setData("text/plain", "X\tY\nZ");
      const delegate = vi.fn(() => false);
      expect(
        handleEditorPaste({
          event: new ClipboardEvent("paste", { clipboardData: transfer }),
          editor,
          defaultPasteHandler: delegate,
        }),
      ).toBe(true);
      expect(delegate).not.toHaveBeenCalled();
      expect(editor.document).toStrictEqual(before);
      expect(useVault.getState().error).toContain("結合セル");
    },
  );

  it("uses caller rowIndex for column ops under colspan, deletes fully rowspanned rows, and focuses top-left on reverse merge", async () => {
    const { editor } = mountEditor([
      {
        id: "t-colspan",
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: ["A1", "B1", "C1", "D1"] }, { cells: ["A2", "B2", "C2", "D2"] }],
        },
      },
      {
        id: "t-rowspan",
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: ["R1A", "R1B"] }, { cells: ["R2A", "R2B"] }, { cells: ["R3A", "R3B"] }],
        },
      },
      {
        id: "t-rev",
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: ["L1", "M1", "R1"] }, { cells: ["L2", "M2", "R2"] }],
        },
      },
    ]);

    // 4-column table with row 0 cols 0-1 merged (colspan=2): row 0 has 3 cells, row 1 has 4 cells.
    expect(
      mergeTableNeighbor(editor, "right", { blockId: "t-colspan", rowIndex: 0, colIndex: 0 }),
    ).toBe(true);
    // Col 2 on row 1 is C (cannot move left into colspan=2, moves right swapping C and D).
    expect(
      moveTableColumn(editor, "left", { blockId: "t-colspan", rowIndex: 1, colIndex: 2 }),
    ).toBe(false);
    expect(
      moveTableColumn(editor, "right", { blockId: "t-colspan", rowIndex: 1, colIndex: 2 }),
    ).toBe(true);
    expect(tableGrid(editor, "t-colspan")).toStrictEqual([
      ["A1\nB1", "", "D1", "C1"],
      ["A2", "B2", "D2", "C2"],
    ]);
    // Deleting row 1 colIndex 3 removes C (out of bounds on row 0).
    expect(deleteTableColumn(editor, { blockId: "t-colspan", rowIndex: 1, colIndex: 3 })).toBe(
      true,
    );
    expect(tableGrid(editor, "t-colspan")).toStrictEqual([
      ["A1\nB1", "", "D1"],
      ["A2", "B2", "D2"],
    ]);
    // Deleting row 1 colIndex 1 removes B and shrinks row 0 colspan from 2 to 1 (must not remove D).
    expect(deleteTableColumn(editor, { blockId: "t-colspan", rowIndex: 1, colIndex: 1 })).toBe(
      true,
    );
    expect(tableGrid(editor, "t-colspan")).toStrictEqual([
      ["A1\nB1", "D1"],
      ["A2", "D2"],
    ]);

    // Row 1 completely covered by rowspan=2 from row 0 (rows[1].cells.length === 0).
    expect(
      mergeTableNeighbor(editor, "down", { blockId: "t-rowspan", rowIndex: 0, colIndex: 0 }),
    ).toBe(true);
    expect(
      mergeTableNeighbor(editor, "down", { blockId: "t-rowspan", rowIndex: 0, colIndex: 1 }),
    ).toBe(true);
    const spannedBlock = requireTableBlock(editor, "t-rowspan");
    expect(normalizeTableContent(spannedBlock.content).rows[1]?.cells).toHaveLength(0);
    expect(deleteTableRow(editor, { blockId: "t-rowspan", rowIndex: 99 })).toBe(false);
    expect(deleteTableRow(editor, { blockId: "missing-block", rowIndex: 0 })).toBe(false);
    expect(moveTableRow(editor, "down", { blockId: "t-rowspan", rowIndex: 1 })).toBe(false);
    expect(deleteTableRow(editor, { blockId: "t-rowspan", rowIndex: 1 })).toBe(true);
    expect(tableGrid(editor, "t-rowspan")).toStrictEqual([
      ["R1A\nR2A", "R1B\nR2B"],
      ["R3A", "R3B"],
    ]);

    // Reverse-direction Shift+Click selection (col 1 -> col 0) focuses the merged top-left cell (0, 0).
    const tables = container.querySelectorAll("table");
    const revTable = tables.item(2);
    const revCells = Array.from(revTable.querySelectorAll("td, th"));
    const revLeft = revCells.at(0);
    const revMid = revCells.at(1);
    assert(revLeft);
    assert(revMid);
    focusCellDom(editor, revMid);
    await userEvent.click(page.elementLocator(revLeft), { modifiers: ["Shift"] });
    await expect.poll(() => getTableCursorContext(editor)?.hasMultiCellSelection).toBe(true);
    expect(mergeTableSelection(editor)).toBe(true);
    await expect
      .poll(() => getCursorLocation(editor))
      .toStrictEqual({ blockId: "t-rev", row: 0, col: 0 });
  });
});
