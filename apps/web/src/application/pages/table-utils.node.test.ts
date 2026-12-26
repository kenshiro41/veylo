import { describe, expect, it } from "vite-plus/test";
import {
  canMergeRect,
  canMergeWithNeighbor,
  canSplitTableCell,
  deleteTableColumnData,
  deleteTableRowData,
  getNeighborMergeRect,
  mergeTableRectData,
  moveTableColumnData,
  resetTableColumnWidths,
  setTableCellsColor,
  splitTableCellData,
  toggleTableHeaderCol,
  toggleTableHeaderRow,
} from "@/application/pages/table-geometry";
import {
  applyTsvGridToTable,
  extractInlineText,
  extractTableTextGrid,
  parseTsvGrid,
  serializeTableToTsv,
} from "@/application/pages/table-tsv";
import {
  addTableColumnData,
  addTableRowData,
  buildOccupancyGrid,
  canDeleteColumn,
  canDeleteRow,
  canMoveColumn,
  canMoveRow,
  getTableDimensions,
  moveTableRowData,
  normalizeTableContent,
} from "@/application/pages/table-utils";

function gridText(raw: unknown): string[][] {
  return extractTableTextGrid(normalizeTableContent(raw));
}

describe("table utilities", () => {
  it("normalizes legacy string, array, and tableCell formats without losing metadata", () => {
    const normalized = normalizeTableContent({
      type: "tableContent",
      headerRows: 1,
      columnWidths: [140],
      rows: [
        {
          cells: ["見出し", [{ type: "text", text: "配列", styles: { bold: true } }]],
        },
        {
          cells: [
            {
              type: "tableCell",
              content: [{ type: "text", text: "セル", styles: {} }],
              props: { backgroundColor: "blue", textColor: "gray" },
            },
            [],
          ],
        },
      ],
    });
    expect(normalized.headerRows).toBe(1);
    expect(normalized.columnWidths).toEqual([140, undefined]);
    expect(extractInlineText(normalized.rows[0].cells[0].content)).toBe("見出し");
    expect(normalized.rows[1].cells[0].props).toMatchObject({
      colspan: 1,
      rowspan: 1,
      backgroundColor: "blue",
      textColor: "gray",
      textAlignment: "left",
    });
  });

  it("enforces delete and move boundaries and blocks moves across merged spans", () => {
    const single = normalizeTableContent({ rows: [{ cells: ["only"] }] });
    expect(canDeleteRow(single)).toBe(false);
    expect(canDeleteColumn(single)).toBe(false);
    expect(deleteTableRowData(single, 0)).toBeNull();
    expect(deleteTableColumnData(single, 0)).toBeNull();

    const basic = normalizeTableContent({
      headerRows: 1,
      columnWidths: [100, 200],
      rows: [{ cells: ["A1", "B1"] }, { cells: ["A2", "B2"] }],
    });
    expect(canMoveRow(basic, 0, "up")).toBe(false);
    expect(canMoveRow(basic, 1, "down")).toBe(false);
    const movedRow = moveTableRowData(basic, 0, "down");
    expect(gridText(movedRow)).toEqual([
      ["A2", "B2"],
      ["A1", "B1"],
    ]);

    expect(canMoveColumn(basic, 0, "left")).toBe(false);
    expect(canMoveColumn(basic, 1, "right")).toBe(false);
    const movedCol = moveTableColumnData(basic, 0, "right");
    expect(gridText(movedCol)).toEqual([
      ["B1", "A1"],
      ["B2", "A2"],
    ]);
    expect(movedCol?.columnWidths).toEqual([200, 100]);

    const mergedRow = mergeTableRectData(basic, { top: 0, left: 0, bottom: 2, right: 1 });
    expect(mergedRow).not.toBeNull();
    if (!mergedRow) return;
    expect(canMoveRow(mergedRow, 0, "down")).toBe(false);
    expect(canMoveRow(mergedRow, 1, "up")).toBe(false);

    const mergedCol = mergeTableRectData(basic, { top: 0, left: 0, bottom: 1, right: 2 });
    expect(mergedCol).not.toBeNull();
    if (!mergedCol) return;
    expect(canMoveColumn(mergedCol, 0, "right")).toBe(false);
    expect(canMoveColumn(mergedCol, 1, "left")).toBe(false);
  });

  it("merges without silent data loss, rejects partial overlaps, and splits back cleanly", () => {
    const table = normalizeTableContent({
      rows: [{ cells: ["A1", "B1"] }, { cells: ["A2", "B2"] }],
    });
    expect(canMergeWithNeighbor(table, { row: 0, col: 0 }, "right")).toBe(true);
    expect(canMergeWithNeighbor(table, { row: 0, col: 1 }, "right")).toBe(false);

    const rightRect = getNeighborMergeRect(table, { row: 0, col: 0 }, "right");
    expect(rightRect).toEqual({ top: 0, left: 0, bottom: 1, right: 2 });
    if (!rightRect) return;

    const merged = mergeTableRectData(table, rightRect);
    expect(merged).not.toBeNull();
    if (!merged) return;
    expect(merged.rows[0].cells).toHaveLength(1);
    expect(merged.rows[0].cells[0].props.colspan).toBe(2);
    expect(extractInlineText(merged.rows[0].cells[0].content)).toBe("A1\nB1");

    // Partial overlap with the 2-column merged cell is rejected.
    expect(canMergeRect(merged, { top: 0, left: 0, bottom: 2, right: 1 })).toBe(false);
    expect(canMergeWithNeighbor(merged, { row: 0, col: 0 }, "down")).toBe(false);

    expect(canSplitTableCell(merged, { row: 0, col: 0 })).toBe(true);
    const split = splitTableCellData(merged, { row: 0, col: 0 });
    expect(split?.rows[0].cells).toHaveLength(2);
    expect(gridText(split)).toEqual([
      ["A1\nB1", ""],
      ["A2", "B2"],
    ]);
  });

  it("preserves occupancy when adding or deleting rows and columns through spans", () => {
    const base = normalizeTableContent({
      headerRows: 1,
      headerCols: 1,
      rows: [{ cells: ["A1", "B1", "C1"] }, { cells: ["A2", "B2", "C2"] }],
    });
    const spanned = mergeTableRectData(base, { top: 0, left: 0, bottom: 2, right: 1 });
    expect(spanned).not.toBeNull();
    if (!spanned) return;

    const withRow = addTableRowData(spanned, 0, "below");
    expect(getTableDimensions(withRow)).toEqual({ rows: 3, cols: 3 });
    expect(buildOccupancyGrid(withRow)[0][0]?.rowspan).toBe(3);

    const afterDeleteRow = deleteTableRowData(withRow, 0);
    expect(afterDeleteRow).not.toBeNull();
    if (!afterDeleteRow) return;
    expect(getTableDimensions(afterDeleteRow)).toEqual({ rows: 2, cols: 3 });
    expect(afterDeleteRow.headerRows).toBeUndefined();
    expect(extractInlineText(afterDeleteRow.rows[0].cells[0].content)).toBe("A1\nA2");

    const withCol = addTableColumnData(spanned, 1, "right");
    expect(getTableDimensions(withCol)).toEqual({ rows: 2, cols: 4 });
    const afterDeleteCol = deleteTableColumnData(withCol, 0);
    expect(afterDeleteCol).not.toBeNull();
    if (!afterDeleteCol) return;
    expect(getTableDimensions(afterDeleteCol)).toEqual({ rows: 2, cols: 3 });
    expect(afterDeleteCol.headerCols).toBeUndefined();
  });

  it("toggles headers, updates cell colors, resets column widths, and handles TSV round-trips", () => {
    let table = normalizeTableContent({
      columnWidths: [150, 220],
      rows: [{ cells: ["a", "b"] }, { cells: ["c", "d"] }],
    });
    table = toggleTableHeaderRow(table);
    table = toggleTableHeaderCol(table);
    table = setTableCellsColor(table, [{ row: 0, col: 1 }], "background", "yellow");
    table = setTableCellsColor(table, [{ row: 0, col: 1 }], "text", "red");
    expect(table.headerRows).toBe(1);
    expect(table.headerCols).toBe(1);
    expect(table.rows[0].cells[1].props).toMatchObject({
      backgroundColor: "yellow",
      textColor: "red",
    });
    expect(resetTableColumnWidths(table).columnWidths).toEqual([undefined, undefined]);

    const tsv = serializeTableToTsv([
      ["A\t1", 'B"2'],
      ["C\n3", "D"],
    ]);
    expect(parseTsvGrid(tsv)).toEqual([
      ["A\t1", 'B"2'],
      ["C\n3", "D"],
    ]);
    expect(parseTsvGrid("plain text without tabs")).toBeNull();
    expect(parseTsvGrid("a\tb\nc\r\n")).toEqual([
      ["a", "b"],
      ["c", ""],
    ]);

    const expanded = applyTsvGridToTable(
      normalizeTableContent({ rows: [{ cells: ["x"] }] }),
      { row: 0, col: 0 },
      [
        ["1", "2"],
        ["3", "4"],
      ],
    );
    if (!expanded) throw new Error("Expected TSV paste to succeed");
    expect(getTableDimensions(expanded)).toEqual({ rows: 2, cols: 2 });
    expect(gridText(expanded)).toEqual([
      ["1", "2"],
      ["3", "4"],
    ]);
  });

  it("covers TSV bounds, malformed lines, non-zero offset paste, and nested inline text", () => {
    expect(extractInlineText(null)).toBe("");
    expect(extractInlineText(["a", { text: "b" }, { content: [{ text: "c" }] }])).toBe("abc");

    expect(parseTsvGrid('a\t"unterminated')).toEqual([["a", "unterminated"]]);
    expect(parseTsvGrid("a\tb\rc\r")).toEqual([
      ["a", "b"],
      ["c", ""],
    ]);
    expect(parseTsvGrid("a\tb\r\nc\td\r")).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    expect(parseTsvGrid(Array.from({ length: 201 }, () => "a\tb").join("\n"))).toBeNull();
    expect(parseTsvGrid(Array.from({ length: 51 }, () => "a").join("\t"))).toBeNull();
    expect(
      parseTsvGrid(
        Array.from({ length: 120 }, () => Array.from({ length: 45 }, () => "x").join("\t")).join(
          "\n",
        ),
      ),
    ).toBeNull();
    const wide = "x\t".repeat(49) + "x";
    const ragged = (rows: number) => wide + "\na\tb".repeat(rows - 1);
    expect(parseTsvGrid(ragged(100))?.[99]).toHaveLength(50);
    expect(parseTsvGrid(ragged(101))).toBeNull();
    expect(parseTsvGrid(ragged(200))).toBeNull();

    const base = normalizeTableContent({
      headerRows: 2,
      rows: [{ cells: ["A1", "B1"] }, { cells: ["A2", "B2"] }, { cells: ["A3", "B3"] }],
    });
    const insertedAboveHeader = addTableRowData(base, 0, "above");
    expect(insertedAboveHeader.headerRows).toBe(3);

    const merged = mergeTableRectData(base, { top: 0, left: 0, bottom: 2, right: 2 });
    expect(merged).not.toBeNull();
    if (!merged) return;
    expect(extractTableTextGrid(merged)).toEqual([
      ["A1\nB1\nA2\nB2", ""],
      ["", ""],
      ["A3", "B3"],
    ]);
    expect(extractTableTextGrid(merged, { top: 2, left: 0, bottom: 3, right: 2 })).toEqual([
      ["A3", "B3"],
    ]);
    expect(applyTsvGridToTable(merged, { row: 0, col: 0 }, [["new", "value"]])).toBeNull();
    expect(applyTsvGridToTable(merged, { row: 2, col: 0 }, [["new", "value"]])).not.toBeNull();
    const widened = addTableColumnData(merged, 0, "right");
    expect(widened.rows[0].cells[0].props.colspan).toBe(3);

    expect(deleteTableRowData(base, -1)).toBeNull();
    expect(deleteTableRowData(base, 99)).toBeNull();
    expect(deleteTableColumnData(base, -1)).toBeNull();
    expect(deleteTableColumnData(base, 99)).toBeNull();
    expect(moveTableRowData(base, -1, "up")).toBeNull();
    expect(moveTableColumnData(base, 99, "right")).toBeNull();
    expect(canMergeRect(base, { top: 0, left: 0, bottom: 1, right: 1 })).toBe(false);
    expect(getNeighborMergeRect(base, { row: 2, col: 0 }, "down")).toBeNull();

    const offsetApplied = applyTsvGridToTable(
      normalizeTableContent({ rows: [{ cells: ["x"] }] }),
      { row: 1, col: 1 },
      [["p", "q"]],
    );
    if (!offsetApplied) throw new Error("Expected TSV paste to succeed");
    expect(getTableDimensions(offsetApplied)).toEqual({ rows: 2, cols: 3 });
    expect(gridText(offsetApplied)[1]).toEqual(["", "p", "q"]);

    const normalizedBad = normalizeTableContent("not-an-object");
    expect(getTableDimensions(normalizedBad)).toEqual({ rows: 0, cols: 0 });
  });

  it("moves columns containing rowspan cells cleanly without introducing undefined slots", () => {
    const base = normalizeTableContent({
      headerRows: 1,
      headerCols: 1,
      columnWidths: [100, 120, 140],
      rows: [{ cells: ["A1", "B1", "C1"] }, { cells: ["A2", "B2", "C2"] }],
    });
    const spanned = mergeTableRectData(base, { top: 0, left: 2, bottom: 2, right: 3 });
    expect(spanned).not.toBeNull();
    if (!spanned) return;

    const movedLeft = moveTableColumnData(spanned, 2, "left");
    expect(movedLeft).not.toBeNull();
    if (!movedLeft) return;
    expect(movedLeft.rows[0]?.cells).toHaveLength(3);
    expect(movedLeft.rows[1]?.cells).toHaveLength(2);
    for (const row of movedLeft.rows) {
      expect(row.cells).not.toContain(undefined);
    }
    expect(movedLeft.columnWidths).toEqual([100, 140, 120]);
    expect(movedLeft.headerRows).toBe(1);
    expect(movedLeft.headerCols).toBe(1);
    expect(gridText(movedLeft)).toEqual([
      ["A1", "C1\nC2", "B1"],
      ["A2", "", "B2"],
    ]);
    expect(buildOccupancyGrid(movedLeft)[1]?.[1]).toMatchObject({
      row: 0,
      col: 1,
      rowspan: 2,
    });

    const movedBack = moveTableColumnData(movedLeft, 1, "right");
    expect(movedBack).not.toBeNull();
    if (!movedBack) return;
    expect(gridText(movedBack)).toEqual([
      ["A1", "B1", "C1\nC2"],
      ["A2", "B2", ""],
    ]);
    expect(movedBack.columnWidths).toEqual([100, 120, 140]);
  });

  it("does not mutate the input table when applyTsvGridToTable needs no expansion", () => {
    const original = normalizeTableContent({
      rows: [{ cells: ["A1", "B1"] }, { cells: ["A2", "B2"] }],
    });
    const updated = applyTsvGridToTable(original, { row: 0, col: 0 }, [["X1", "Y1"]]);
    if (!updated) throw new Error("Expected TSV paste to succeed");
    expect(gridText(updated)).toEqual([
      ["X1", "Y1"],
      ["A2", "B2"],
    ]);
    expect(gridText(original)).toEqual([
      ["A1", "B1"],
      ["A2", "B2"],
    ]);
  });

  it("inserts an empty cells array at boundaries completely covered by rowspan without widening columns", () => {
    const base = normalizeTableContent({
      rows: [{ cells: ["A1", "B1"] }, { cells: ["A2", "B2"] }],
    });
    const spanCol0 = mergeTableRectData(base, { top: 0, left: 0, bottom: 2, right: 1 });
    if (!spanCol0) throw new Error("Failed to merge col 0");
    const fullySpanned = mergeTableRectData(spanCol0, { top: 0, left: 1, bottom: 2, right: 2 });
    if (!fullySpanned) throw new Error("Failed to merge col 1");
    expect(fullySpanned.rows[1]?.cells).toHaveLength(0);

    const inserted = addTableRowData(fullySpanned, 1, "above");
    expect(inserted.rows).toHaveLength(3);
    expect(inserted.rows[1]?.cells).toHaveLength(0);
    expect(getTableDimensions(inserted)).toEqual({ rows: 3, cols: 2 });
    expect(inserted.rows[0]?.cells[0]?.props.rowspan).toBe(3);
    expect(inserted.rows[0]?.cells[1]?.props.rowspan).toBe(3);
    const grid = buildOccupancyGrid(inserted);
    expect(grid).toHaveLength(3);
    for (const row of grid) {
      expect(row).toHaveLength(2);
      expect(row.every((slot) => slot !== null)).toBe(true);
    }

    const emptyTable = normalizeTableContent({ rows: [] });
    const firstRow = addTableRowData(emptyTable, 0, "below");
    expect(firstRow.rows).toHaveLength(1);
    expect(firstRow.rows[0]?.cells).toHaveLength(1);
  });
});
