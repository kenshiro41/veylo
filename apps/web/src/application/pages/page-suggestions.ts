import * as v from "valibot";
import { idSchema, isRecord } from "@veylo/shared";

export type SuggestionKind = "insert" | "delete";
export type SuggestionDecision = "accept" | "reject";

export interface SuggestionMark {
  kind: SuggestionKind;
  id: string;
  author: string;
  createdAt: number;
}

const MAX_TIMESTAMP = 8_640_000_000_000_000;
const TIMESTAMP_PATTERN = /^(?:0|[1-9]\d*)$/u;

function isValidTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIMESTAMP;
}

function isSuggestionKind(value: unknown): value is SuggestionKind {
  return value === "insert" || value === "delete";
}

export function encodeSuggestionMark(mark: SuggestionMark): string {
  if (
    !isSuggestionKind(mark.kind) ||
    !v.is(idSchema, mark.id) ||
    !v.is(idSchema, mark.author) ||
    !isValidTimestamp(mark.createdAt)
  ) {
    throw new Error("変更提案の形式が不正です");
  }
  return `${mark.kind}:${mark.id}:${mark.author}:${mark.createdAt}`;
}

export function parseSuggestionMark(value: unknown): SuggestionMark | undefined {
  if (typeof value !== "string") return undefined;
  const parts = value.split(":");
  if (parts.length !== 4) return undefined;
  const [kind, id, author, createdAtRaw] = parts;
  if (!isSuggestionKind(kind) || !v.is(idSchema, id) || !v.is(idSchema, author)) {
    return undefined;
  }
  if (!TIMESTAMP_PATTERN.test(createdAtRaw)) return undefined;
  const createdAt = Number(createdAtRaw);
  if (!isValidTimestamp(createdAt)) return undefined;
  return { kind, id, author, createdAt };
}

function stripSuggestionFromTextNode(
  entry: Record<string, unknown>,
): Record<string, unknown> | null {
  if (entry.type !== "text" || !isRecord(entry.styles) || !("suggestion" in entry.styles)) {
    return entry;
  }
  const parsed = parseSuggestionMark(entry.styles.suggestion);
  if (parsed?.kind === "insert") return null;
  const { suggestion: _removed, ...styles } = entry.styles;
  return { ...entry, styles };
}

function stripInlineContent(entries: unknown[]): unknown[] {
  const result: unknown[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) {
      result.push(entry);
      continue;
    }
    if (entry.type === "link" && Array.isArray(entry.content)) {
      result.push({ ...entry, content: stripInlineContent(entry.content) });
      continue;
    }
    const normalized = stripSuggestionFromTextNode(entry);
    if (normalized !== null) result.push(normalized);
  }
  return result;
}

function stripTableCell(cell: unknown): unknown {
  if (Array.isArray(cell)) return stripInlineContent(cell);
  if (isRecord(cell) && Array.isArray(cell.content)) {
    return { ...cell, content: stripInlineContent(cell.content) };
  }
  return cell;
}

function stripTableRow(row: unknown): unknown {
  if (!isRecord(row) || !Array.isArray(row.cells)) return row;
  return { ...row, cells: row.cells.map(stripTableCell) };
}

function stripBlockContent(block: Record<string, unknown>): Record<string, unknown> {
  if (block.type === "table" && isRecord(block.content) && Array.isArray(block.content.rows)) {
    return {
      ...block,
      content: { ...block.content, rows: block.content.rows.map(stripTableRow) },
    };
  }
  if (Array.isArray(block.content)) {
    return { ...block, content: stripInlineContent(block.content) };
  }
  return block;
}

export function stripUnapprovedSuggestionsFromBlocks(blocks: unknown[]): unknown[] {
  return blocks.map((entry) => {
    if (!isRecord(entry)) return entry;
    const stripped = stripBlockContent(entry);
    if (Array.isArray(stripped.children)) {
      return { ...stripped, children: stripUnapprovedSuggestionsFromBlocks(stripped.children) };
    }
    return stripped;
  });
}
