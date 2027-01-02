import { createStyleSpec } from "@blocknote/core";
import * as Y from "yjs";
import { isRecord } from "@veylo/shared";
import {
  encodeSuggestionMark,
  parseSuggestionMark,
  type SuggestionDecision,
  type SuggestionMark,
} from "./page-suggestions";

export interface PageSuggestion {
  id: string;
  author: string;
  createdAt: number;
  insertedText: string;
  deletedText: string;
}

export type SuggestionReviewChange = {
  decision: SuggestionDecision;
  suggestionId?: string;
};

export interface TextSuggestionInput {
  blockIndex?: number;
  offset: number;
  deleteCount?: number;
  insertText?: string;
  id?: string;
  author: string;
  createdAt?: number;
}

export const suggestionStyleSpec = createStyleSpec(
  { type: "suggestion", propSchema: "string" },
  {
    render(value) {
      const parsed = parseSuggestionMark(value);
      const dom = document.createElement("span");
      if (parsed) {
        dom.className = parsed.kind === "insert" ? "bn-suggestion-insert" : "bn-suggestion-delete";
        dom.setAttribute("data-suggestion-id", parsed.id);
        dom.setAttribute("data-suggestion-kind", parsed.kind);
      }
      return { dom, contentDOM: dom };
    },
    parse(element) {
      const raw =
        element.getAttribute("data-value") ??
        element.getAttribute("data-style-value") ??
        element.getAttribute("data-suggestion");
      return raw && parseSuggestionMark(raw) ? raw : undefined;
    },
  },
);
suggestionStyleSpec.implementation.mark.config.inclusive = false;

interface SuggestionSpan {
  offset: number;
  length: number;
  mark: SuggestionMark;
}

function collectXmlTexts(node: Y.XmlFragment | Y.XmlElement, out: Y.XmlText[]): void {
  for (const child of node.toArray()) {
    if (child instanceof Y.XmlText) {
      out.push(child);
    } else if (child instanceof Y.XmlElement) {
      collectXmlTexts(child, out);
    }
  }
}

function listBodyXmlTexts(doc: Y.Doc): Y.XmlText[] {
  const texts: Y.XmlText[] = [];
  collectXmlTexts(doc.getXmlFragment("body"), texts);
  return texts;
}

function readRawSuggestionAttribute(attributes: unknown): unknown {
  if (!isRecord(attributes)) return undefined;
  const attr = attributes.suggestion;
  if (isRecord(attr)) return attr.stringValue;
  return typeof attr === "string" ? attr : undefined;
}

function readDeltaParts(xmlText: Y.XmlText): { insert: unknown; attributes?: unknown }[] {
  const raw: unknown = xmlText.toDelta();
  if (!Array.isArray(raw)) return [];
  const parts: { insert: unknown; attributes?: unknown }[] = [];
  for (const entry of raw) {
    if (isRecord(entry)) {
      parts.push({ insert: entry.insert, attributes: entry.attributes });
    }
  }
  return parts;
}

function appendSuggestionPart(
  suggestions: Map<string, PageSuggestion>,
  mark: SuggestionMark,
  text: string,
): void {
  const existing = suggestions.get(mark.id);
  if (!existing) {
    suggestions.set(mark.id, {
      id: mark.id,
      author: mark.author,
      createdAt: mark.createdAt,
      insertedText: mark.kind === "insert" ? text : "",
      deletedText: mark.kind === "delete" ? text : "",
    });
    return;
  }
  existing.createdAt = Math.min(existing.createdAt, mark.createdAt);
  if (mark.kind === "insert") existing.insertedText += text;
  else existing.deletedText += text;
}

export function readSuggestions(doc: Y.Doc): PageSuggestion[] {
  const suggestions = new Map<string, PageSuggestion>();
  for (const xmlText of listBodyXmlTexts(doc)) {
    for (const part of readDeltaParts(xmlText)) {
      if (typeof part.insert !== "string" || part.insert.length === 0) continue;
      const mark = parseSuggestionMark(readRawSuggestionAttribute(part.attributes));
      if (mark) appendSuggestionPart(suggestions, mark, part.insert);
    }
  }
  return Array.from(suggestions.values()).filter(
    (entry) => entry.insertedText.length > 0 || entry.deletedText.length > 0,
  );
}

export function applyTextSuggestion(doc: Y.Doc, input: TextSuggestionInput): string {
  const xmlTexts = listBodyXmlTexts(doc);
  const blockIndex = input.blockIndex ?? 0;
  const target =
    Number.isSafeInteger(blockIndex) && blockIndex >= 0 ? xmlTexts.at(blockIndex) : undefined;
  if (!target) throw new Error("対象のブロックが見つかりません");
  const deleteCount = input.deleteCount ?? 0;
  const insertText = input.insertText ?? "";
  const { offset } = input;
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(deleteCount) ||
    offset < 0 ||
    deleteCount < 0 ||
    offset + deleteCount > target.length ||
    (deleteCount === 0 && insertText.length === 0)
  ) {
    throw new Error("変更提案の範囲が不正です");
  }
  const id = input.id ?? crypto.randomUUID();
  const createdAt = input.createdAt ?? Date.now();
  const deleteMark =
    deleteCount > 0
      ? encodeSuggestionMark({ kind: "delete", id, author: input.author, createdAt })
      : undefined;
  const insertMark =
    insertText.length > 0
      ? encodeSuggestionMark({ kind: "insert", id, author: input.author, createdAt })
      : undefined;
  doc.transact(() => {
    if (deleteMark !== undefined) {
      target.format(offset, deleteCount, { suggestion: { stringValue: deleteMark } });
    }
    if (insertMark !== undefined) {
      target.insert(offset + deleteCount, insertText, {
        suggestion: { stringValue: insertMark },
      });
    }
  });
  return id;
}

function collectMatchingSpans(xmlText: Y.XmlText, suggestionId?: string): SuggestionSpan[] {
  const spans: SuggestionSpan[] = [];
  let offset = 0;
  for (const part of readDeltaParts(xmlText)) {
    const length = typeof part.insert === "string" ? part.insert.length : 1;
    const mark = parseSuggestionMark(readRawSuggestionAttribute(part.attributes));
    if (mark && length > 0 && (suggestionId === undefined || mark.id === suggestionId)) {
      spans.push({ offset, length, mark });
    }
    offset += length;
  }
  return spans;
}

export function resolveSuggestions(doc: Y.Doc, change: SuggestionReviewChange): number {
  const matches: { xmlText: Y.XmlText; spans: SuggestionSpan[] }[] = [];
  const resolvedIds = new Set<string>();
  for (const xmlText of listBodyXmlTexts(doc)) {
    const spans = collectMatchingSpans(xmlText, change.suggestionId);
    if (!spans.length) continue;
    matches.push({ xmlText, spans });
    for (const span of spans) resolvedIds.add(span.mark.id);
  }
  if (!matches.length) {
    if (change.suggestionId !== undefined) throw new Error("変更提案が見つかりません");
    return 0;
  }
  doc.transact(() => {
    for (const { xmlText, spans } of matches) {
      for (const span of spans.toReversed()) {
        const shouldDeleteText =
          (change.decision === "accept" && span.mark.kind === "delete") ||
          (change.decision === "reject" && span.mark.kind === "insert");
        if (shouldDeleteText) {
          xmlText.delete(span.offset, span.length);
        } else {
          xmlText.format(span.offset, span.length, { suggestion: null });
        }
      }
    }
  });
  return resolvedIds.size;
}
