import {
  deleteTableColumnData,
  deleteTableRowData,
  getNeighborMergeRect,
  mergeTableRectData,
  resetTableColumnWidths,
  setTableCellsColor,
  splitTableCellData,
  toggleTableHeaderCol,
  toggleTableHeaderRow,
} from "@/application/pages/table-geometry";
import { extractTableTextGrid, serializeTableToTsv } from "@/application/pages/table-tsv";
import {
  type CellCoord,
  type OccupancyGrid,
  type OccupancySlot,
  addTableColumnData,
  addTableRowData,
  buildOccupancyGrid,
  moveTableColumnData,
  moveTableRowData,
} from "@/application/pages/table-utils";
import type { BlockColor } from "@/ui/editor/editor-block-actions.client";
import {
  type TableActionEditor,
  type TableActionTarget,
  type TableCursorContext,
  buildTableBlockContext,
  commitTableUpdate,
  getTableBlockContext,
  getTableCursorContext,
} from "@/ui/editor/editor-table-context.client";

export type { TableActionEditor, TableActionTarget, TableCursorContext };
export { buildTableBlockContext, commitTableUpdate, getTableBlockContext, getTableCursorContext };

function resolveContext(
  editor: TableActionEditor,
  target?: TableActionTarget,
): TableCursorContext | null {
  return target
    ? getTableBlockContext(editor, target.blockId, { row: target.rowIndex, col: target.colIndex })
    : getTableCursorContext(editor);
}

export function addTableRow(
  editor: TableActionEditor,
  side: "above" | "below",
  target?: { blockId: string; rowIndex: number; colIndex?: number },
): boolean {
  const ctx = resolveContext(
    editor,
    target
      ? { blockId: target.blockId, rowIndex: target.rowIndex, colIndex: target.colIndex ?? 0 }
      : undefined,
  );
  if (!ctx) return false;
  const next = addTableRowData(ctx.table, ctx.absRow, side);
  const nextRow = side === "above" ? ctx.absRow : ctx.absRow + 1;
  return commitTableUpdate(editor, ctx.blockId, next, {
    row: nextRow,
    col: target?.colIndex ?? ctx.colIndex,
  });
}

export function addTableColumn(
  editor: TableActionEditor,
  side: "left" | "right",
  target?: { blockId: string; rowIndex?: number; colIndex: number },
): boolean {
  const ctx = resolveContext(
    editor,
    target
      ? { blockId: target.blockId, rowIndex: target.rowIndex ?? 0, colIndex: target.colIndex }
      : undefined,
  );
  if (!ctx) return false;
  const next = addTableColumnData(ctx.table, ctx.absCol, side);
  const nextCol = side === "left" ? ctx.colIndex : ctx.colIndex + 1;
  return commitTableUpdate(editor, ctx.blockId, next, { row: ctx.rowIndex, col: nextCol });
}

export function deleteTableRow(
  editor: TableActionEditor,
  target?: { blockId: string; rowIndex: number },
): boolean {
  const ctx = resolveContext(
    editor,
    target ? { blockId: target.blockId, rowIndex: target.rowIndex, colIndex: 0 } : undefined,
  );
  if (!ctx) return false;
  const next = deleteTableRowData(ctx.table, ctx.absRow);
  if (!next) return false;
  return commitTableUpdate(editor, ctx.blockId, next, {
    row: Math.min(ctx.absRow, next.rows.length - 1),
    col: 0,
  });
}

export function deleteTableColumn(
  editor: TableActionEditor,
  target?: { blockId: string; colIndex: number },
): boolean {
  const ctx = resolveContext(
    editor,
    target ? { blockId: target.blockId, rowIndex: 0, colIndex: target.colIndex } : undefined,
  );
  if (!ctx) return false;
  const next = deleteTableColumnData(ctx.table, ctx.absCol);
  if (!next) return false;
  return commitTableUpdate(editor, ctx.blockId, next, {
    row: ctx.rowIndex,
    col: Math.max(0, ctx.colIndex - 1),
  });
}

export function moveTableRow(
  editor: TableActionEditor,
  direction: "up" | "down",
  target?: { blockId: string; rowIndex: number },
): boolean {
  const ctx = resolveContext(
    editor,
    target ? { blockId: target.blockId, rowIndex: target.rowIndex, colIndex: 0 } : undefined,
  );
  if (!ctx) return false;
  const next = moveTableRowData(ctx.table, ctx.absRow, direction);
  if (!next) return false;
  const nextRow = direction === "up" ? ctx.absRow - 1 : ctx.absRow + 1;
  return commitTableUpdate(editor, ctx.blockId, next, { row: nextRow, col: ctx.colIndex });
}

export function moveTableColumn(
  editor: TableActionEditor,
  direction: "left" | "right",
  target?: { blockId: string; colIndex: number },
): boolean {
  const ctx = resolveContext(
    editor,
    target ? { blockId: target.blockId, rowIndex: 0, colIndex: target.colIndex } : undefined,
  );
  if (!ctx) return false;
  const next = moveTableColumnData(ctx.table, ctx.absCol, direction);
  if (!next) return false;
  const nextCol = direction === "left" ? ctx.colIndex - 1 : ctx.colIndex + 1;
  return commitTableUpdate(editor, ctx.blockId, next, { row: ctx.rowIndex, col: nextCol });
}

export function toggleTableHeader(
  editor: TableActionEditor,
  axis: "row" | "column",
  blockId?: string,
): boolean {
  const ctx = resolveContext(editor, blockId ? { blockId, rowIndex: 0, colIndex: 0 } : undefined);
  if (!ctx) return false;
  const next = axis === "row" ? toggleTableHeaderRow(ctx.table) : toggleTableHeaderCol(ctx.table);
  return commitTableUpdate(editor, ctx.blockId, next, { row: ctx.rowIndex, col: ctx.colIndex });
}

export function mergeTableSelection(editor: TableActionEditor): boolean {
  const ctx = getTableCursorContext(editor);
  if (!ctx || !ctx.canMergeSelection) return false;
  const next = mergeTableRectData(ctx.table, ctx.selectionRect);
  if (!next) return false;
  return commitTableUpdate(editor, ctx.blockId, next, {
    row: ctx.selectionRect.top,
    col: ctx.colIndex,
  });
}

export function mergeTableNeighbor(
  editor: TableActionEditor,
  direction: "right" | "down",
  target?: TableActionTarget,
): boolean {
  const ctx = resolveContext(editor, target);
  if (!ctx) return false;
  const rect = getNeighborMergeRect(ctx.table, { row: ctx.rowIndex, col: ctx.colIndex }, direction);
  if (!rect) return false;
  const next = mergeTableRectData(ctx.table, rect);
  if (!next) return false;
  return commitTableUpdate(editor, ctx.blockId, next, { row: ctx.rowIndex, col: ctx.colIndex });
}

export function splitActiveTableCell(
  editor: TableActionEditor,
  target?: TableActionTarget,
): boolean {
  const ctx = resolveContext(editor, target);
  if (!ctx) return false;
  const next = splitTableCellData(ctx.table, { row: ctx.rowIndex, col: ctx.colIndex });
  if (!next) return false;
  return commitTableUpdate(editor, ctx.blockId, next, { row: ctx.rowIndex, col: ctx.colIndex });
}

function collectUniqueCoords(slots: Iterable<OccupancySlot | null | undefined>): CellCoord[] {
  const seen = new Set<string>();
  const coords: CellCoord[] = [];
  for (const slot of slots) {
    if (!slot) continue;
    const key = `${slot.row}:${slot.col}`;
    if (seen.has(key)) continue;
    seen.add(key);
    coords.push({ row: slot.row, col: slot.col });
  }
  return coords;
}

function collectRowCoords(grid: OccupancyGrid, absRow: number): CellCoord[] {
  return collectUniqueCoords(grid.at(absRow) ?? []);
}

function collectColumnCoords(grid: OccupancyGrid, absCol: number): CellCoord[] {
  return collectUniqueCoords(grid.map((row) => row.at(absCol)));
}

export function setTableCellColor(
  editor: TableActionEditor,
  options: {
    kind: "text" | "background";
    color: BlockColor;
    scope: "cell" | "row" | "column";
    target?: TableActionTarget;
  },
): boolean {
  const ctx = resolveContext(editor, options.target);
  if (!ctx) return false;
  const grid = buildOccupancyGrid(ctx.table);
  const coords: CellCoord[] =
    options.scope === "cell"
      ? ctx.selectedCoords
      : options.scope === "row"
        ? collectRowCoords(grid, ctx.absRow)
        : collectColumnCoords(grid, ctx.absCol);
  const next = setTableCellsColor(ctx.table, coords, options.kind, options.color);
  return commitTableUpdate(editor, ctx.blockId, next, { row: ctx.rowIndex, col: ctx.colIndex });
}

export function resetActiveTableColumnWidths(editor: TableActionEditor, blockId?: string): boolean {
  const ctx = resolveContext(editor, blockId ? { blockId, rowIndex: 0, colIndex: 0 } : undefined);
  if (!ctx || !ctx.hasCustomWidths) return false;
  return commitTableUpdate(editor, ctx.blockId, resetTableColumnWidths(ctx.table), {
    row: ctx.rowIndex,
    col: ctx.colIndex,
  });
}

export async function copyTableAsTsv(editor: TableActionEditor): Promise<boolean> {
  const ctx = getTableCursorContext(editor);
  if (!ctx) return false;
  const clipboard: Partial<Pick<Clipboard, "writeText">> | undefined =
    typeof navigator === "undefined" ? undefined : navigator.clipboard;
  if (!clipboard || typeof clipboard.writeText !== "function") {
    return false;
  }
  const rect = ctx.hasMultiCellSelection ? ctx.selectionRect : undefined;
  const tsv = serializeTableToTsv(extractTableTextGrid(ctx.table, rect));
  try {
    await clipboard.writeText(tsv);
    return true;
  } catch {
    return false;
  }
}
