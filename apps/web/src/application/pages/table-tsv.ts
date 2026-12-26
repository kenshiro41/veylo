import {
  type NormalizedTableContent,
  type TableRect,
  addTableColumnData,
  addTableRowData,
  buildOccupancyGrid,
  cloneTableContent,
  getTableDimensions,
} from "@/application/pages/table-utils";
import { isRecord } from "@veylo/shared";

const MAX_TSV_ROWS = 200;
const MAX_TSV_COLS = 50;
const MAX_TSV_CELLS = 5000;

export function extractInlineText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const item of content) {
    if (typeof item === "string") {
      out += item;
    } else if (isRecord(item) && typeof item.text === "string") {
      out += item.text;
    } else if (isRecord(item) && Array.isArray(item.content)) {
      out += extractInlineText(item.content);
    }
  }
  return out;
}

/**
 * Quote TSV cells containing tabs, newlines, or double quotes.
 * Leading formula characters (`=`, `+`, `-`, `@`) are deliberately preserved verbatim so negative
 * numbers and formulas round-trip losslessly inside user-owned E2EE notes.
 */
function escapeTsvCell(value: string): string {
  if (!/[\t\r\n"]/.test(value)) return value;
  return `"${value.replaceAll('"', '""')}"`;
}

/** Serialize a rectangular text grid into TSV, keeping formula-like prefixes verbatim. */
export function serializeTableToTsv(rows: readonly (readonly string[])[]): string {
  return rows.map((row) => row.map(escapeTsvCell).join("\t")).join("\n");
}

function stripTrailingNewline(raw: string): string {
  if (raw.endsWith("\r\n")) return raw.slice(0, -2);
  if (raw.endsWith("\n") || raw.endsWith("\r")) return raw.slice(0, -1);
  return raw;
}

function readQuotedField(input: string, start: number): { value: string; next: number } {
  let value = "";
  let i = start + 1;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '"' && input[i + 1] === '"') {
      value += '"';
      i += 2;
      continue;
    }
    if (ch === '"') return { value, next: i + 1 };
    value += ch;
    i++;
  }
  return { value, next: i };
}

function isDelimiterAt(input: string, index: number): boolean {
  if (index >= input.length) return true;
  const ch = input[index];
  return ch === "\t" || ch === "\n" || ch === "\r";
}

function advanceLineIndex(input: string, index: number): number {
  return input[index] === "\r" && input[index + 1] === "\n" ? index + 2 : index + 1;
}

function parseTsvRows(input: string): string[][] | null {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let i = 0;
  let cellCount = 0;
  while (i <= input.length) {
    if (i < input.length && input[i] === '"' && field.length === 0) {
      const parsed = readQuotedField(input, i);
      field = parsed.value;
      i = parsed.next;
      continue;
    }
    if (!isDelimiterAt(input, i)) {
      field += input[i++];
      continue;
    }
    row.push(field);
    field = "";
    if (++cellCount > MAX_TSV_CELLS) return null;
    if (i < input.length && input[i] === "\t") {
      i++;
      continue;
    }
    rows.push(row);
    if (rows.length > MAX_TSV_ROWS) return null;
    if (i >= input.length) break;
    row = [];
    i = advanceLineIndex(input, i);
  }
  return rows;
}

/** Parse tab-separated plain text into a rectangular grid, or return null if not multi-cell TSV. */
export function parseTsvGrid(raw: string): string[][] | null {
  if (!raw.includes("\t")) return null;
  const rows = parseTsvRows(stripTrailingNewline(raw));
  if (!rows || rows.length === 0) return null;
  let maxCols = 0;
  let totalCells = 0;
  for (const row of rows) {
    if (row.length > maxCols) maxCols = row.length;
    totalCells += row.length;
  }
  if (maxCols > MAX_TSV_COLS || rows.length * maxCols > MAX_TSV_CELLS || totalCells < 2) {
    return null;
  }
  return rows.map((row) =>
    row.length < maxCols
      ? [...row, ...Array.from({ length: maxCols - row.length }, () => "")]
      : row,
  );
}

export function extractTableTextGrid(table: NormalizedTableContent, rect?: TableRect): string[][] {
  const grid = buildOccupancyGrid(table);
  const { rows, cols } = getTableDimensions(table);
  const top = rect?.top ?? 0;
  const left = rect?.left ?? 0;
  const bottom = rect?.bottom ?? rows;
  const right = rect?.right ?? cols;
  const out: string[][] = [];
  for (let r = top; r < bottom; r++) {
    const line: string[] = [];
    for (let c = left; c < right; c++) {
      const slot = grid.at(r)?.at(c);
      if (!slot || slot.absRow !== r || slot.absCol !== c) {
        line.push("");
      } else {
        line.push(extractInlineText(table.rows[slot.row].cells[slot.col].content));
      }
    }
    out.push(line);
  }
  return out;
}

export function applyTsvGridToTable(
  table: NormalizedTableContent,
  startAbs: { row: number; col: number },
  gridData: readonly (readonly string[])[],
): NormalizedTableContent | null {
  let next = cloneTableContent(table);
  const requiredRows = startAbs.row + gridData.length;
  while (getTableDimensions(next).rows < requiredRows) {
    next = addTableRowData(next, getTableDimensions(next).rows - 1, "below");
  }
  const maxGridCols = gridData.reduce((acc, row) => Math.max(acc, row.length), 0);
  const requiredCols = startAbs.col + maxGridCols;
  while (getTableDimensions(next).cols < requiredCols) {
    next = addTableColumnData(next, getTableDimensions(next).cols - 1, "right");
  }
  const occ = buildOccupancyGrid(next);
  for (let dr = 0; dr < gridData.length; dr++) {
    for (let dc = 0; dc < gridData[dr].length; dc++) {
      const absRow = startAbs.row + dr;
      const absCol = startAbs.col + dc;
      const slot = occ.at(absRow)?.at(absCol);
      if (!slot || slot.absRow !== absRow || slot.absCol !== absCol) return null;
      const value = gridData[dr][dc];
      next.rows[slot.row].cells[slot.col].content =
        value.length > 0 ? [{ type: "text", text: value, styles: {} }] : [];
    }
  }
  return next;
}
