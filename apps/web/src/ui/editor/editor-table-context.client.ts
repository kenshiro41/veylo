import { TableBehaviorExtension } from "@blocknote/core/extensions";
import {
  canMergeRect,
  canMergeWithNeighbor,
  canSplitTableCell,
} from "@/application/pages/table-geometry";
import {
  type CellCoord,
  type NormalizedTableCell,
  type NormalizedTableContent,
  type TableRect,
  buildOccupancyGrid,
  canDeleteColumn,
  canDeleteRow,
  canMoveColumn,
  canMoveRow,
  findCellSlot,
  getTableDimensions,
  normalizeTableContent,
} from "@/application/pages/table-utils";
import type { VeyloEditor } from "@/ui/editor/editor-commands.client";
import { isRecord } from "@veylo/shared";

export type TableCursorContext = {
  blockId: string;
  table: NormalizedTableContent;
  rowIndex: number;
  colIndex: number;
  absRow: number;
  absCol: number;
  cell: NormalizedTableCell;
  rowCount: number;
  colCount: number;
  selectionRect: TableRect;
  selectedCoords: CellCoord[];
  hasMultiCellSelection: boolean;
  canDeleteRow: boolean;
  canDeleteCol: boolean;
  canMoveRowUp: boolean;
  canMoveRowDown: boolean;
  canMoveColLeft: boolean;
  canMoveColRight: boolean;
  canMergeSelection: boolean;
  canMergeRight: boolean;
  canMergeDown: boolean;
  canSplitCell: boolean;
  hasHeaderRow: boolean;
  hasHeaderCol: boolean;
  hasCustomWidths: boolean;
};

export type TableRowHandleContext = {
  blockId: string;
  rowIndex: number;
  canDeleteRow: boolean;
  canMoveRowUp: boolean;
  canMoveRowDown: boolean;
  hasHeaderRow: boolean;
  textColor: string;
  backgroundColor: string;
};

export type TableActionTarget = {
  blockId: string;
  rowIndex: number;
  colIndex: number;
};

export type TableActionEditor = Pick<VeyloEditor, "getExtension" | "isEditable" | "focus"> & {
  getBlock: (id: string) => { id: string; type: string; content?: unknown } | undefined;
  getTextCursorPosition: () => { block: { id: string; type: string } };
  updateBlock: (id: string, update: { type: "table"; content: NormalizedTableContent }) => unknown;
  prosemirrorState: Pick<VeyloEditor["prosemirrorState"], "doc">;
};

function findTableBlockIdAndCoord(
  editor: TableActionEditor,
): { blockId: string; coord: CellCoord; selected: CellCoord[] } | null {
  const block = editor.getTextCursorPosition().block;
  if (block.type !== "table") return null;
  const behavior = editor.getExtension(TableBehaviorExtension);
  const cellSel = behavior?.getCellSelection();
  if (!cellSel) return null;
  return { blockId: block.id, coord: cellSel.from, selected: cellSel.cells };
}

function computeSelectionRect(
  table: NormalizedTableContent,
  selected: readonly CellCoord[],
  fallbackSlot: { absRow: number; absCol: number; colspan: number; rowspan: number },
): TableRect {
  const grid = buildOccupancyGrid(table);
  let top = fallbackSlot.absRow;
  let left = fallbackSlot.absCol;
  let bottom = fallbackSlot.absRow + fallbackSlot.rowspan;
  let right = fallbackSlot.absCol + fallbackSlot.colspan;
  for (const coord of selected) {
    const slot = findCellSlot(grid, coord);
    if (!slot) continue;
    if (slot.absRow < top) top = slot.absRow;
    if (slot.absCol < left) left = slot.absCol;
    if (slot.absRow + slot.rowspan > bottom) bottom = slot.absRow + slot.rowspan;
    if (slot.absCol + slot.colspan > right) right = slot.absCol + slot.colspan;
  }
  return { top, left, bottom, right };
}

function buildContext(
  blockId: string,
  table: NormalizedTableContent,
  coord: CellCoord,
  selected: readonly CellCoord[],
): TableCursorContext | null {
  const grid = buildOccupancyGrid(table);
  const { rows: rowCount, cols: colCount } = getTableDimensions(table);
  const slot = findCellSlot(grid, coord);
  const cell = table.rows.at(coord.row)?.cells.at(coord.col);
  if (!slot || !cell) return null;
  const selectionRect = computeSelectionRect(table, selected, slot);
  const hasMultiCellSelection = selected.length >= 2;
  return {
    blockId,
    table,
    rowIndex: coord.row,
    colIndex: coord.col,
    absRow: slot.absRow,
    absCol: slot.absCol,
    cell,
    rowCount,
    colCount,
    selectionRect,
    selectedCoords: selected.length > 0 ? [...selected] : [coord],
    hasMultiCellSelection,
    canDeleteRow: canDeleteRow(table),
    canDeleteCol: canDeleteColumn(table),
    canMoveRowUp: canMoveRow(table, slot.absRow, "up"),
    canMoveRowDown: canMoveRow(table, slot.absRow, "down"),
    canMoveColLeft: canMoveColumn(table, slot.absCol, "left"),
    canMoveColRight: canMoveColumn(table, slot.absCol, "right"),
    canMergeSelection: hasMultiCellSelection && canMergeRect(table, selectionRect),
    canMergeRight: canMergeWithNeighbor(table, coord, "right"),
    canMergeDown: canMergeWithNeighbor(table, coord, "down"),
    canSplitCell: canSplitTableCell(table, coord),
    hasHeaderRow: Boolean(table.headerRows),
    hasHeaderCol: Boolean(table.headerCols),
    hasCustomWidths: table.columnWidths.some((width) => width !== undefined),
  };
}

export function getTableCursorContext(editor: TableActionEditor): TableCursorContext | null {
  const found = findTableBlockIdAndCoord(editor);
  if (!found) return null;
  const block = editor.getBlock(found.blockId);
  if (!block || block.type !== "table") return null;
  return buildContext(
    found.blockId,
    normalizeTableContent(block.content),
    found.coord,
    found.selected,
  );
}

export function buildTableRowHandleContext(
  blockId: string,
  content: unknown,
  rowIndex: number,
): TableRowHandleContext | null {
  const table = normalizeTableContent(content);
  if (rowIndex < 0 || rowIndex >= table.rows.length) return null;
  const grid = buildOccupancyGrid(table);
  const firstSlot = grid.at(rowIndex)?.find((slot) => slot !== null);
  const firstCell = firstSlot ? table.rows.at(firstSlot.row)?.cells.at(firstSlot.col) : undefined;
  return {
    blockId,
    rowIndex,
    canDeleteRow: canDeleteRow(table),
    canMoveRowUp: canMoveRow(table, rowIndex, "up"),
    canMoveRowDown: canMoveRow(table, rowIndex, "down"),
    hasHeaderRow: Boolean(table.headerRows),
    textColor: firstCell?.props.textColor ?? "default",
    backgroundColor: firstCell?.props.backgroundColor ?? "default",
  };
}

export function buildTableBlockContext(
  blockId: string,
  content: unknown,
  coord: CellCoord,
): TableCursorContext | null {
  return buildContext(blockId, normalizeTableContent(content), coord, [coord]);
}

export function getTableBlockContext(
  editor: TableActionEditor,
  blockId: string,
  coord: CellCoord,
): TableCursorContext | null {
  const block = editor.getBlock(blockId);
  if (!block || block.type !== "table") return null;
  return buildTableBlockContext(blockId, block.content, coord);
}

function findTableCellTextPos(
  editor: TableActionEditor,
  blockId: string,
  targetRow: number,
  targetCol: number,
): number | null {
  const doc = editor.prosemirrorState.doc;
  let tablePos = -1;
  doc.descendants((node, pos) => {
    if (tablePos >= 0) return false;
    if (node.type.name === "blockContainer" && node.attrs.id === blockId) {
      if (node.firstChild?.type.name === "table") tablePos = pos + 1;
      return false;
    }
    return true;
  });
  if (tablePos < 0) return null;
  const tableNode = doc.nodeAt(tablePos);
  if (!tableNode || tableNode.childCount === 0) return null;
  const clampedRow = Math.max(0, Math.min(targetRow, tableNode.childCount - 1));
  let rowPos = tablePos + 1;
  for (let r = 0; r < tableNode.childCount; r++) {
    const rowNode = tableNode.child(r);
    if (r === clampedRow) {
      const clampedCol = Math.max(0, Math.min(targetCol, rowNode.childCount - 1));
      let cellPos = rowPos + 1;
      for (let c = 0; c < clampedCol; c++) cellPos += rowNode.child(c).nodeSize;
      return Math.min(cellPos + 2, doc.content.size);
    }
    rowPos += rowNode.nodeSize;
  }
  return null;
}

export function setEditorTextSelection(editor: TableActionEditor, pos: number): void {
  const tiptap: unknown = Reflect.get(editor, "_tiptapEditor");
  if (!isRecord(tiptap)) return;
  const firstCommands: unknown = tiptap.commands;
  if (isRecord(firstCommands) && typeof firstCommands.setTextSelection === "function") {
    Reflect.apply(firstCommands.setTextSelection, firstCommands, [pos]);
  }
  // Read commands again after dispatch so scrollIntoView does not reuse the pre-selection tr.
  const nextCommands: unknown = tiptap.commands;
  if (isRecord(nextCommands) && typeof nextCommands.scrollIntoView === "function") {
    Reflect.apply(nextCommands.scrollIntoView, nextCommands, []);
  }
}

function focusTableCell(
  editor: TableActionEditor,
  blockId: string,
  rowIndex: number,
  colIndex: number,
): void {
  const pos = findTableCellTextPos(editor, blockId, rowIndex, colIndex);
  if (pos !== null) setEditorTextSelection(editor, pos);
  editor.focus();
}

export function commitTableUpdate(
  editor: TableActionEditor,
  blockId: string,
  nextTable: NormalizedTableContent,
  focusCoord?: CellCoord,
): boolean {
  const block = editor.getBlock(blockId);
  if (!block || block.type !== "table") return false;
  editor.updateBlock(blockId, {
    type: "table",
    content: nextTable,
  });
  if (focusCoord) focusTableCell(editor, blockId, focusCoord.row, focusCoord.col);
  else editor.focus();
  return true;
}
