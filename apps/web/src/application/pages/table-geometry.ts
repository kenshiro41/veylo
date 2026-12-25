import {
  type CellCoord,
  type EditorInlineItem,
  type NormalizedTableCell,
  type NormalizedTableContent,
  type OccupancyGrid,
  type OccupancySlot,
  type TableCellColor,
  type TableRect,
  buildOccupancyGrid,
  canMoveColumn,
  cloneTableCell,
  cloneTableContent,
  createEmptyTableCell,
  findCellSlot,
  getTableDimensions,
} from "@/application/pages/table-utils";

function clampHeader(current: number | undefined, deletedIndex: number): number | undefined {
  if (current === undefined || current <= 0) return undefined;
  const next = deletedIndex < current ? current - 1 : current;
  return next > 0 ? next : undefined;
}

type CellEntry = { slot: OccupancySlot; cell: NormalizedTableCell };

function collectAllAnchors(table: NormalizedTableContent, grid: OccupancyGrid): CellEntry[] {
  const seen = new Set<string>();
  const entries: CellEntry[] = [];
  for (let r = 0; r < table.rows.length; r++) {
    for (const slot of grid[r]) {
      if (!slot) continue;
      const key = `${slot.row}:${slot.col}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ slot, cell: cloneTableCell(table.rows[slot.row].cells[slot.col]) });
    }
  }
  return entries;
}

function rebuildRowsFromEntries(
  rowCount: number,
  entries: readonly { absRow: number; absCol: number; cell: NormalizedTableCell }[],
): NormalizedTableContent["rows"] {
  const buckets = Array.from(
    { length: rowCount },
    () => [] as { absCol: number; cell: NormalizedTableCell }[],
  );
  for (const entry of entries) {
    buckets.at(entry.absRow)?.push({ absCol: entry.absCol, cell: entry.cell });
  }
  return buckets.map((bucket) => ({
    cells: bucket.toSorted((a, b) => a.absCol - b.absCol).map((item) => item.cell),
  }));
}

export function deleteTableRowData(
  table: NormalizedTableContent,
  rowIndex: number,
): NormalizedTableContent | null {
  if (table.rows.length <= 1 || rowIndex < 0 || rowIndex >= table.rows.length) return null;
  const grid = buildOccupancyGrid(table);
  const kept: { absRow: number; absCol: number; cell: NormalizedTableCell }[] = [];
  for (const { slot, cell } of collectAllAnchors(table, grid)) {
    const endRow = slot.absRow + slot.rowspan;
    if (slot.absRow < rowIndex && endRow > rowIndex) {
      cell.props.rowspan -= 1;
      kept.push({ absRow: slot.absRow, absCol: slot.absCol, cell });
    } else if (slot.absRow === rowIndex && slot.rowspan > 1) {
      cell.props.rowspan -= 1;
      kept.push({ absRow: slot.absRow, absCol: slot.absCol, cell });
    } else if (slot.absRow < rowIndex) {
      kept.push({ absRow: slot.absRow, absCol: slot.absCol, cell });
    } else if (slot.absRow > rowIndex) {
      kept.push({ absRow: slot.absRow - 1, absCol: slot.absCol, cell });
    }
  }
  const headerRows = clampHeader(table.headerRows, rowIndex);
  return {
    type: "tableContent",
    columnWidths: [...table.columnWidths],
    ...(headerRows !== undefined ? { headerRows } : {}),
    ...(table.headerCols !== undefined ? { headerCols: table.headerCols } : {}),
    rows: rebuildRowsFromEntries(table.rows.length - 1, kept),
  };
}

export function deleteTableColumnData(
  table: NormalizedTableContent,
  absColIndex: number,
): NormalizedTableContent | null {
  const grid = buildOccupancyGrid(table);
  const cols = grid.at(0)?.length ?? 0;
  if (cols <= 1 || absColIndex < 0 || absColIndex >= cols) return null;
  const kept: { absRow: number; absCol: number; cell: NormalizedTableCell }[] = [];
  for (const { slot, cell } of collectAllAnchors(table, grid)) {
    const endCol = slot.absCol + slot.colspan;
    if (slot.absCol <= absColIndex && endCol > absColIndex) {
      if (slot.colspan <= 1) continue;
      cell.props.colspan -= 1;
      kept.push({ absRow: slot.absRow, absCol: slot.absCol, cell });
    } else {
      const nextCol = slot.absCol > absColIndex ? slot.absCol - 1 : slot.absCol;
      kept.push({ absRow: slot.absRow, absCol: nextCol, cell });
    }
  }
  const widths = Array.from({ length: cols }, (_, i) => table.columnWidths.at(i));
  widths.splice(absColIndex, 1);
  const headerCols = clampHeader(table.headerCols, absColIndex);
  return {
    type: "tableContent",
    columnWidths: widths,
    ...(table.headerRows !== undefined ? { headerRows: table.headerRows } : {}),
    ...(headerCols !== undefined ? { headerCols } : {}),
    rows: rebuildRowsFromEntries(table.rows.length, kept),
  };
}

export function moveTableColumnData(
  table: NormalizedTableContent,
  absColIndex: number,
  direction: "left" | "right",
): NormalizedTableContent | null {
  if (!canMoveColumn(table, absColIndex, direction)) return null;
  const grid = buildOccupancyGrid(table);
  const target = direction === "left" ? absColIndex - 1 : absColIndex + 1;
  const moved = collectAllAnchors(table, grid).map(({ slot, cell }) => {
    let nextAbsCol = slot.absCol;
    if (slot.absCol === absColIndex) nextAbsCol = target;
    else if (slot.absCol === target) nextAbsCol = absColIndex;
    return { absRow: slot.absRow, absCol: nextAbsCol, cell };
  });
  const columnWidths = [...table.columnWidths];
  const widthTemp = columnWidths[absColIndex];
  columnWidths[absColIndex] = columnWidths[target];
  columnWidths[target] = widthTemp;
  return {
    type: "tableContent",
    columnWidths,
    ...(table.headerRows !== undefined ? { headerRows: table.headerRows } : {}),
    ...(table.headerCols !== undefined ? { headerCols: table.headerCols } : {}),
    rows: rebuildRowsFromEntries(table.rows.length, moved),
  };
}

function isRectClean(grid: OccupancyGrid, rect: TableRect): boolean {
  for (let r = rect.top; r < rect.bottom; r++) {
    for (let c = rect.left; c < rect.right; c++) {
      const slot = grid.at(r)?.at(c);
      if (!slot) return false;
      if (
        slot.absRow < rect.top ||
        slot.absRow + slot.rowspan > rect.bottom ||
        slot.absCol < rect.left ||
        slot.absCol + slot.colspan > rect.right
      ) {
        return false;
      }
    }
  }
  return true;
}

function rectAnchorSlots(grid: OccupancyGrid, rect: TableRect): OccupancySlot[] {
  const seen = new Set<string>();
  const slots: OccupancySlot[] = [];
  for (let r = rect.top; r < rect.bottom; r++) {
    for (let c = rect.left; c < rect.right; c++) {
      const slot = grid.at(r)?.at(c);
      if (!slot) continue;
      const key = `${slot.row}:${slot.col}`;
      if (seen.has(key)) continue;
      seen.add(key);
      slots.push(slot);
    }
  }
  return slots;
}

export function canMergeRect(table: NormalizedTableContent, rect: TableRect): boolean {
  const { rows, cols } = getTableDimensions(table);
  if (rect.top < 0 || rect.left < 0 || rect.bottom > rows || rect.right > cols) return false;
  if (rect.top >= rect.bottom || rect.left >= rect.right) return false;
  const grid = buildOccupancyGrid(table);
  return isRectClean(grid, rect) && rectAnchorSlots(grid, rect).length >= 2;
}

export function getNeighborMergeRect(
  table: NormalizedTableContent,
  coord: CellCoord,
  direction: "right" | "down",
): TableRect | null {
  const grid = buildOccupancyGrid(table);
  const slot = findCellSlot(grid, coord);
  if (!slot) return null;
  if (direction === "right") {
    const neighbor = grid.at(slot.absRow)?.at(slot.absCol + slot.colspan);
    if (!neighbor || neighbor.absRow !== slot.absRow || neighbor.rowspan !== slot.rowspan) {
      return null;
    }
    const rect: TableRect = {
      top: slot.absRow,
      left: slot.absCol,
      bottom: slot.absRow + slot.rowspan,
      right: neighbor.absCol + neighbor.colspan,
    };
    return isRectClean(grid, rect) ? rect : null;
  }
  const neighbor = grid.at(slot.absRow + slot.rowspan)?.at(slot.absCol);
  if (!neighbor || neighbor.absCol !== slot.absCol || neighbor.colspan !== slot.colspan) {
    return null;
  }
  const rect: TableRect = {
    top: slot.absRow,
    left: slot.absCol,
    bottom: neighbor.absRow + neighbor.rowspan,
    right: slot.absCol + slot.colspan,
  };
  return isRectClean(grid, rect) ? rect : null;
}

export function canMergeWithNeighbor(
  table: NormalizedTableContent,
  coord: CellCoord,
  direction: "right" | "down",
): boolean {
  return getNeighborMergeRect(table, coord, direction) !== null;
}

function appendMergedContent(
  target: EditorInlineItem[],
  incoming: readonly EditorInlineItem[],
): void {
  if (incoming.length === 0) return;
  if (target.length > 0) target.push({ type: "text", text: "\n", styles: {} });
  target.push(...incoming);
}

/** Merge a clean rectangular region, concatenating all non-empty cell contents without silent loss. */
export function mergeTableRectData(
  table: NormalizedTableContent,
  rect: TableRect,
): NormalizedTableContent | null {
  if (!canMergeRect(table, rect)) return null;
  const grid = buildOccupancyGrid(table);
  const anchors = rectAnchorSlots(grid, rect);
  const absorbed = new Set(anchors.map((slot) => `${slot.row}:${slot.col}`));
  const topLeft = grid.at(rect.top)?.at(rect.left);
  if (!topLeft) return null;
  const topLeftKey = `${topLeft.row}:${topLeft.col}`;
  const mergedContent: EditorInlineItem[] = [];
  for (const slot of anchors) {
    appendMergedContent(mergedContent, table.rows[slot.row].cells[slot.col].content);
  }
  const entries: { absRow: number; absCol: number; cell: NormalizedTableCell }[] = [];
  for (const { slot, cell } of collectAllAnchors(table, grid)) {
    const key = `${slot.row}:${slot.col}`;
    if (key === topLeftKey) {
      cell.content = mergedContent;
      cell.props.colspan = rect.right - rect.left;
      cell.props.rowspan = rect.bottom - rect.top;
      entries.push({ absRow: slot.absRow, absCol: slot.absCol, cell });
    } else if (!absorbed.has(key)) {
      entries.push({ absRow: slot.absRow, absCol: slot.absCol, cell });
    }
  }
  return {
    ...cloneTableContent(table),
    rows: rebuildRowsFromEntries(table.rows.length, entries),
  };
}

export function canSplitTableCell(table: NormalizedTableContent, coord: CellCoord): boolean {
  const cell = table.rows.at(coord.row)?.cells.at(coord.col);
  return cell !== undefined && (cell.props.colspan > 1 || cell.props.rowspan > 1);
}

export function splitTableCellData(
  table: NormalizedTableContent,
  coord: CellCoord,
): NormalizedTableContent | null {
  if (!canSplitTableCell(table, coord)) return null;
  const grid = buildOccupancyGrid(table);
  const target = findCellSlot(grid, coord);
  if (!target) return null;
  const entries: { absRow: number; absCol: number; cell: NormalizedTableCell }[] = [];
  for (const { slot, cell } of collectAllAnchors(table, grid)) {
    if (slot.row === target.row && slot.col === target.col) {
      cell.props.colspan = 1;
      cell.props.rowspan = 1;
    }
    entries.push({ absRow: slot.absRow, absCol: slot.absCol, cell });
  }
  for (let r = target.absRow; r < target.absRow + target.rowspan; r++) {
    for (let c = target.absCol; c < target.absCol + target.colspan; c++) {
      if (r === target.absRow && c === target.absCol) continue;
      entries.push({ absRow: r, absCol: c, cell: createEmptyTableCell() });
    }
  }
  return {
    ...cloneTableContent(table),
    rows: rebuildRowsFromEntries(table.rows.length, entries),
  };
}

export function toggleTableHeaderRow(table: NormalizedTableContent): NormalizedTableContent {
  const next = cloneTableContent(table);
  if (next.headerRows) delete next.headerRows;
  else next.headerRows = 1;
  return next;
}

export function toggleTableHeaderCol(table: NormalizedTableContent): NormalizedTableContent {
  const next = cloneTableContent(table);
  if (next.headerCols) delete next.headerCols;
  else next.headerCols = 1;
  return next;
}

export function setTableCellsColor(
  table: NormalizedTableContent,
  coords: readonly CellCoord[],
  kind: "text" | "background",
  color: TableCellColor,
): NormalizedTableContent {
  const next = cloneTableContent(table);
  for (const { row, col } of coords) {
    const cell = next.rows.at(row)?.cells.at(col);
    if (!cell) continue;
    if (kind === "text") cell.props.textColor = color;
    else cell.props.backgroundColor = color;
  }
  return next;
}

export function resetTableColumnWidths(table: NormalizedTableContent): NormalizedTableContent {
  const next = cloneTableContent(table);
  const { cols } = getTableDimensions(table);
  next.columnWidths = Array.from<number | undefined>({ length: cols });
  return next;
}
