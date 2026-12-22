import type {
  DefaultInlineContentSchema,
  DefaultStyleSchema,
  InlineContent,
  TableCell,
  TableContent,
} from "@blocknote/core";
import { isRecord } from "@veylo/shared";

export const EDITOR_TABLE_OPTIONS = {
  splitCells: true,
  cellBackgroundColor: true,
  cellTextColor: true,
  headers: true,
} as const;

export type TableCellColor =
  | "default"
  | "gray"
  | "brown"
  | "red"
  | "orange"
  | "yellow"
  | "green"
  | "blue"
  | "purple"
  | "pink";

type TableTextAlignment = "left" | "center" | "right" | "justify";
export type EditorInlineItem = InlineContent<DefaultInlineContentSchema, DefaultStyleSchema>;
export type NormalizedTableCell = TableCell<DefaultInlineContentSchema, DefaultStyleSchema> & {
  props: {
    colspan: number;
    rowspan: number;
    backgroundColor: string;
    textColor: string;
    textAlignment: TableTextAlignment;
  };
};
type NormalizedTableRow = { cells: NormalizedTableCell[] };
export type NormalizedTableContent = Omit<
  TableContent<DefaultInlineContentSchema, DefaultStyleSchema>,
  "rows"
> & {
  rows: NormalizedTableRow[];
};

export type CellCoord = { row: number; col: number };
export type TableRect = { top: number; left: number; bottom: number; right: number };
export type OccupancySlot = {
  row: number;
  col: number;
  absRow: number;
  absCol: number;
  colspan: number;
  rowspan: number;
};
export type OccupancyGrid = (OccupancySlot | null)[][];

function positiveInt(value: unknown, fallback = 1): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

function nonEmptyString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function normalizeTextAlignment(value: unknown): TableTextAlignment {
  if (value === "center" || value === "right" || value === "justify") return value;
  return "left";
}

function normalizeStyles(raw: unknown): Record<string, boolean | string> {
  if (!isRecord(raw)) return {};
  const styles: Record<string, boolean | string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "boolean" || typeof value === "string") styles[key] = value;
  }
  return styles;
}

function normalizeStyledText(raw: unknown) {
  if (typeof raw === "string") return { type: "text" as const, text: raw, styles: {} };
  if (!isRecord(raw) || raw.type !== "text" || typeof raw.text !== "string") return null;
  return { type: "text" as const, text: raw.text, styles: normalizeStyles(raw.styles) };
}

function normalizeInlineItem(raw: unknown): EditorInlineItem | null {
  const textNode = normalizeStyledText(raw);
  if (textNode) return textNode;
  if (!isRecord(raw) || raw.type !== "link" || typeof raw.href !== "string") return null;
  const children = Array.isArray(raw.content)
    ? raw.content.map(normalizeStyledText).filter((item) => item !== null)
    : [];
  return { type: "link", href: raw.href, content: children };
}

function normalizeInlineArray(raw: unknown): EditorInlineItem[] {
  if (typeof raw === "string") {
    return raw.length > 0 ? [{ type: "text", text: raw, styles: {} }] : [];
  }
  if (!Array.isArray(raw)) return [];
  const items: EditorInlineItem[] = [];
  for (const entry of raw) {
    const normalized = normalizeInlineItem(entry);
    if (normalized) items.push(normalized);
  }
  return items;
}

export function createEmptyTableCell(): NormalizedTableCell {
  return {
    type: "tableCell",
    content: [],
    props: {
      colspan: 1,
      rowspan: 1,
      backgroundColor: "default",
      textColor: "default",
      textAlignment: "left",
    },
  };
}

export function cloneTableCell(cell: NormalizedTableCell): NormalizedTableCell {
  return { type: "tableCell", content: [...cell.content], props: { ...cell.props } };
}

export function cloneTableContent(table: NormalizedTableContent): NormalizedTableContent {
  return {
    type: "tableContent",
    columnWidths: [...table.columnWidths],
    ...(table.headerRows !== undefined ? { headerRows: table.headerRows } : {}),
    ...(table.headerCols !== undefined ? { headerCols: table.headerCols } : {}),
    rows: table.rows.map((row) => ({ cells: row.cells.map(cloneTableCell) })),
  };
}

function normalizeCell(raw: unknown): NormalizedTableCell {
  if (isRecord(raw) && raw.type === "tableCell") {
    const props = isRecord(raw.props) ? raw.props : {};
    return {
      type: "tableCell",
      content: normalizeInlineArray(raw.content),
      props: {
        colspan: positiveInt(props.colspan, 1),
        rowspan: positiveInt(props.rowspan, 1),
        backgroundColor: nonEmptyString(props.backgroundColor, "default"),
        textColor: nonEmptyString(props.textColor, "default"),
        textAlignment: normalizeTextAlignment(props.textAlignment),
      },
    };
  }
  return { ...createEmptyTableCell(), content: normalizeInlineArray(raw) };
}

function ensureGridRow(grid: OccupancyGrid, row: number): (OccupancySlot | null)[] {
  while (grid.length <= row) grid.push([]);
  return grid[row];
}

function fillSlot(grid: OccupancyGrid, slot: OccupancySlot): void {
  for (let r = slot.absRow; r < slot.absRow + slot.rowspan; r++) {
    const row = ensureGridRow(grid, r);
    for (let c = slot.absCol; c < slot.absCol + slot.colspan; c++) {
      row[c] = slot;
    }
  }
}

function normalizeGridWidth(grid: OccupancyGrid): void {
  let maxCols = 0;
  for (const row of grid) {
    if (row.length > maxCols) maxCols = row.length;
  }
  for (const row of grid) {
    for (let c = 0; c < maxCols; c++) {
      if (row.at(c) === undefined) row[c] = null;
    }
  }
}

export function buildOccupancyGrid(table: NormalizedTableContent): OccupancyGrid {
  const grid: OccupancyGrid = [];
  for (let row = 0; row < table.rows.length; row++) {
    const currentRow = ensureGridRow(grid, row);
    let absCol = 0;
    const cells = table.rows[row].cells;
    for (let col = 0; col < cells.length; col++) {
      while (currentRow.at(absCol) !== null && currentRow.at(absCol) !== undefined) absCol++;
      const cell = cells[col];
      const slot: OccupancySlot = {
        row,
        col,
        absRow: row,
        absCol,
        colspan: cell.props.colspan,
        rowspan: cell.props.rowspan,
      };
      fillSlot(grid, slot);
      absCol += slot.colspan;
    }
  }
  normalizeGridWidth(grid);
  return grid;
}

export function getTableDimensions(table: NormalizedTableContent): { rows: number; cols: number } {
  const grid = buildOccupancyGrid(table);
  return { rows: table.rows.length, cols: grid.at(0)?.length ?? 0 };
}

export function normalizeTableContent(raw: unknown): NormalizedTableContent {
  const source = isRecord(raw) ? raw : {};
  const rawRows = Array.isArray(source.rows) ? source.rows : [];
  const rows: NormalizedTableRow[] = rawRows.map((row) => {
    const rawCells = isRecord(row) && Array.isArray(row.cells) ? row.cells : [];
    return { cells: rawCells.map(normalizeCell) };
  });
  const base: NormalizedTableContent = {
    type: "tableContent",
    columnWidths: [],
    ...(typeof source.headerRows === "number" && source.headerRows > 0
      ? { headerRows: source.headerRows }
      : {}),
    ...(typeof source.headerCols === "number" && source.headerCols > 0
      ? { headerCols: source.headerCols }
      : {}),
    rows,
  };
  const { cols } = getTableDimensions(base);
  const rawWidths: unknown[] = Array.isArray(source.columnWidths) ? source.columnWidths : [];
  base.columnWidths = Array.from({ length: cols }, (_, index) => {
    const value = rawWidths.at(index);
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
  });
  return base;
}

export function findCellSlot(grid: OccupancyGrid, coord: CellCoord): OccupancySlot | null {
  for (const row of grid) {
    for (const slot of row) {
      if (slot && slot.row === coord.row && slot.col === coord.col) return slot;
    }
  }
  return null;
}

export function canDeleteRow(table: NormalizedTableContent): boolean {
  return table.rows.length > 1;
}

export function canDeleteColumn(table: NormalizedTableContent): boolean {
  return getTableDimensions(table).cols > 1;
}

function rowHasSpanningCells(grid: OccupancyGrid, rowIndex: number): boolean {
  const row = grid.at(rowIndex);
  if (!row) return true;
  return row.some((slot) => slot !== null && slot.rowspan > 1);
}

function colHasSpanningCells(grid: OccupancyGrid, absColIndex: number): boolean {
  return grid.some((row) => {
    const slot = row.at(absColIndex);
    return slot !== null && slot !== undefined && slot.colspan > 1;
  });
}

export function canMoveRow(
  table: NormalizedTableContent,
  rowIndex: number,
  direction: "up" | "down",
): boolean {
  const target = direction === "up" ? rowIndex - 1 : rowIndex + 1;
  if (rowIndex < 0 || rowIndex >= table.rows.length) return false;
  if (target < 0 || target >= table.rows.length) return false;
  const grid = buildOccupancyGrid(table);
  return !rowHasSpanningCells(grid, rowIndex) && !rowHasSpanningCells(grid, target);
}

export function canMoveColumn(
  table: NormalizedTableContent,
  absColIndex: number,
  direction: "left" | "right",
): boolean {
  const { cols } = getTableDimensions(table);
  const target = direction === "left" ? absColIndex - 1 : absColIndex + 1;
  if (absColIndex < 0 || absColIndex >= cols) return false;
  if (target < 0 || target >= cols) return false;
  const grid = buildOccupancyGrid(table);
  return !colHasSpanningCells(grid, absColIndex) && !colHasSpanningCells(grid, target);
}

export function moveTableRowData(
  table: NormalizedTableContent,
  rowIndex: number,
  direction: "up" | "down",
): NormalizedTableContent | null {
  if (!canMoveRow(table, rowIndex, direction)) return null;
  const next = cloneTableContent(table);
  const target = direction === "up" ? rowIndex - 1 : rowIndex + 1;
  const temp = next.rows[rowIndex];
  next.rows[rowIndex] = next.rows[target];
  next.rows[target] = temp;
  return next;
}

export function moveTableColumnData(
  table: NormalizedTableContent,
  absColIndex: number,
  direction: "left" | "right",
): NormalizedTableContent | null {
  if (!canMoveColumn(table, absColIndex, direction)) return null;
  const grid = buildOccupancyGrid(table);
  const next = cloneTableContent(table);
  const target = direction === "left" ? absColIndex - 1 : absColIndex + 1;
  for (let r = 0; r < next.rows.length; r++) {
    const slotA = grid[r].at(absColIndex);
    const slotB = grid[r].at(target);
    if (!slotA || !slotB) continue;
    const cells = next.rows[r].cells;
    const temp = cells[slotA.col];
    cells[slotA.col] = cells[slotB.col];
    cells[slotB.col] = temp;
  }
  const widthTemp = next.columnWidths[absColIndex];
  next.columnWidths[absColIndex] = next.columnWidths[target];
  next.columnWidths[target] = widthTemp;
  return next;
}

function expandRowSpansAtBoundary(
  next: NormalizedTableContent,
  grid: OccupancyGrid,
  insertAt: number,
  cols: number,
): number {
  if (insertAt <= 0 || insertAt >= next.rows.length) return 0;
  const spanned = new Set<string>();
  let coveredCols = 0;
  for (let c = 0; c < cols; c++) {
    const slot = grid[insertAt].at(c);
    if (!slot || slot.absRow >= insertAt) continue;
    coveredCols++;
    const key = `${slot.row}:${slot.col}`;
    if (spanned.has(key)) continue;
    spanned.add(key);
    next.rows[slot.row].cells[slot.col].props.rowspan += 1;
  }
  return coveredCols;
}

export function addTableRowData(
  table: NormalizedTableContent,
  rowIndex: number,
  side: "above" | "below",
): NormalizedTableContent {
  const grid = buildOccupancyGrid(table);
  const cols = grid.at(0)?.length ?? 0;
  const next = cloneTableContent(table);
  const insertAt = Math.max(
    0,
    Math.min(next.rows.length, side === "above" ? rowIndex : rowIndex + 1),
  );
  const coveredCols = expandRowSpansAtBoundary(next, grid, insertAt, cols);
  const newCells = Array.from({ length: Math.max(1, cols - coveredCols) }, createEmptyTableCell);
  next.rows.splice(insertAt, 0, { cells: newCells });
  if (next.headerRows !== undefined && insertAt < next.headerRows) next.headerRows += 1;
  return next;
}

function expandSpannedColumn(
  opts: {
    rowCells: NormalizedTableCell[];
    rowIndex: number;
    expanded: Set<string>;
  },
  slot: OccupancySlot,
): void {
  const key = `${slot.row}:${slot.col}`;
  if (opts.expanded.has(key)) return;
  opts.expanded.add(key);
  if (slot.row === opts.rowIndex) opts.rowCells[slot.col].props.colspan += 1;
}

function insertColumnInRow(opts: {
  rowCells: NormalizedTableCell[];
  gridRow: (OccupancySlot | null)[];
  rowIndex: number;
  insertAt: number;
  expanded: Set<string>;
}): void {
  let insertCellIdx = opts.rowCells.length;
  for (const slot of opts.gridRow) {
    if (!slot) continue;
    if (slot.absCol < opts.insertAt && slot.absCol + slot.colspan > opts.insertAt) {
      expandSpannedColumn(opts, slot);
      return;
    }
    if (
      slot.absRow === opts.rowIndex &&
      slot.absCol >= opts.insertAt &&
      insertCellIdx === opts.rowCells.length
    ) {
      insertCellIdx = slot.col;
    }
  }
  opts.rowCells.splice(insertCellIdx, 0, createEmptyTableCell());
}

export function addTableColumnData(
  table: NormalizedTableContent,
  absColIndex: number,
  side: "left" | "right",
): NormalizedTableContent {
  const grid = buildOccupancyGrid(table);
  const cols = grid.at(0)?.length ?? 0;
  const next = cloneTableContent(table);
  const insertAt = Math.max(0, Math.min(cols, side === "left" ? absColIndex : absColIndex + 1));
  const expanded = new Set<string>();
  for (let r = 0; r < next.rows.length; r++) {
    insertColumnInRow({
      rowCells: next.rows[r].cells,
      gridRow: grid[r],
      rowIndex: r,
      insertAt,
      expanded,
    });
  }
  const widths = Array.from({ length: cols }, (_, i) => next.columnWidths.at(i));
  next.columnWidths = [...widths.slice(0, insertAt), undefined, ...widths.slice(insertAt)];
  if (next.headerCols !== undefined && insertAt < next.headerCols) next.headerCols += 1;
  return next;
}
