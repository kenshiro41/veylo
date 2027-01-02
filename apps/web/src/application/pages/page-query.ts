import { type Item } from "@veylo/core";
import { isRecord } from "@veylo/shared";
import { attachmentIds } from "./attachment-ids";
import { resolveCodeLanguage } from "./code-languages";

export type PageQueryFilter = { key: string; value: string; arg?: string };

type PageImageFacts = { alt: string; caption: string };
type PageBlockFacts = {
  types: Set<string>;
  codeLanguages: Set<string>;
  images: PageImageFacts[];
};

const blockFactsCache = new WeakMap<readonly unknown[], PageBlockFacts>();

function localDay(value: string) {
  const date = new Date(value + "T00:00:00");
  return date.getFullYear() === Number(value.slice(0, 4)) &&
    date.getMonth() + 1 === Number(value.slice(5, 7)) &&
    date.getDate() === Number(value.slice(8))
    ? date
    : undefined;
}

function unquote(raw: string): string {
  return raw.startsWith('"') ? raw.slice(1, -1).replace(/\\(["\\])/gu, "$1") : raw;
}

function quoteIfNeeded(value: string): string {
  return /[\s"\\]/u.test(value) ? JSON.stringify(value) : value;
}

function hasBlockUrl(props: Record<string, unknown> | undefined): boolean {
  return Boolean(props && typeof props.url === "string" && props.url.length > 0);
}

function recordImage(props: Record<string, unknown> | undefined, facts: PageBlockFacts): void {
  if (!hasBlockUrl(props)) return;
  facts.images.push({
    alt: props && typeof props.alt === "string" ? props.alt.toLowerCase() : "",
    caption: props && typeof props.caption === "string" ? props.caption.toLowerCase() : "",
  });
  facts.types.add("image");
}

function recordCode(props: Record<string, unknown> | undefined, facts: PageBlockFacts): void {
  facts.types.add("code");
  const raw = props && typeof props.language === "string" ? props.language.trim() : "";
  facts.codeLanguages.add(resolveCodeLanguage(raw) ?? (raw ? raw.toLowerCase() : "text"));
}

function recordBlockKind(
  type: unknown,
  props: Record<string, unknown> | undefined,
  facts: PageBlockFacts,
): void {
  if (type === "table") facts.types.add("table");
  else if (type === "checkListItem") facts.types.add("checklist");
  else if (type === "math" || type === "inlineMath") facts.types.add("math");
  else if (type === "file" && hasBlockUrl(props)) facts.types.add("file");
  else if (type === "callout") facts.types.add("callout");
}

function recordBlockNode(node: Record<string, unknown>, facts: PageBlockFacts): void {
  const props = isRecord(node.props) ? node.props : undefined;
  if (node.type === "image") recordImage(props, facts);
  else if (node.type === "codeBlock") recordCode(props, facts);
  else recordBlockKind(node.type, props, facts);
}

function blockFacts(blocks: readonly unknown[]): PageBlockFacts {
  const cached = blockFactsCache.get(blocks);
  if (cached) return cached;
  const facts: PageBlockFacts = {
    types: new Set(),
    codeLanguages: new Set(),
    images: [],
  };
  const pending: unknown[] = [...blocks];
  const visited = new Set<object>();
  while (pending.length) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      for (const entry of value) pending.push(entry);
      continue;
    }
    if (!isRecord(value) || visited.has(value)) continue;
    visited.add(value);
    recordBlockNode(value, facts);
    for (const field of ["children", "content", "rows", "cells"]) {
      if (value[field] !== undefined) pending.push(value[field]);
    }
  }
  blockFactsCache.set(blocks, facts);
  return facts;
}

export function parsePageQuery(query: string) {
  const filters: PageQueryFilter[] = [];
  const pattern =
    /(?<!\S)(tag:"(?:\\.|[^"\\])+"|tag:[^"\s]\S*|is:(?:favorite|locked)|(?:has|no):(?:attachment|table|checklist|math|file|callout)|(?:has|no):(?:image|code)(?::(?:"(?:\\.|[^"\\])+"|[^"\s]\S*))?|(?:from|to):\d{4}-\d{2}-\d{2})(?=\s|$)/giu;
  const search = query.replace(pattern, (token) => {
    const colon = token.indexOf(":");
    const key = token.slice(0, colon).toLowerCase();
    const raw = token.slice(colon + 1);
    if ((key === "from" || key === "to") && !localDay(raw)) return token;
    if (key === "has" || key === "no") {
      const separator = raw.indexOf(":");
      const value = (separator === -1 ? raw : raw.slice(0, separator)).toLowerCase();
      if (separator === -1) filters.push({ key, value });
      else filters.push({ key, value, arg: unquote(raw.slice(separator + 1)) });
      return "";
    }
    const value = unquote(raw);
    filters.push({ key, value: key === "tag" ? value : value.toLowerCase() });
    return "";
  });
  return { search: filters.length ? search.trim().replace(/\s+/gu, " ") : query, filters };
}

export function formatPageQuery(search: string, filters: readonly PageQueryFilter[]): string {
  const tokens = filters.map((filter) => {
    if (filter.arg !== undefined) {
      return `${filter.key}:${filter.value}:${quoteIfNeeded(filter.arg)}`;
    }
    const value = filter.key === "tag" ? quoteIfNeeded(filter.value) : filter.value;
    return `${filter.key}:${value}`;
  });
  return [search, ...tokens].filter(Boolean).join(" ");
}

function blockFilterTest(
  key: "has" | "no",
  value: string,
  arg: string | undefined,
  uncached: ReadonlySet<string>,
): (item: Item) => boolean {
  const expected = key === "has";
  if (value === "attachment") {
    return (item: Item) =>
      !uncached.has(item.id) && attachmentIds(item.blocks).size > 0 === expected;
  }
  if (value === "image") {
    if (arg === undefined) {
      return (item: Item) =>
        !uncached.has(item.id) && blockFacts(item.blocks).images.length > 0 === expected;
    }
    const needle = arg.toLowerCase();
    return (item: Item) => {
      if (uncached.has(item.id)) return false;
      const matched = blockFacts(item.blocks).images.some(
        (image) => image.alt.includes(needle) || image.caption.includes(needle),
      );
      return matched === expected;
    };
  }
  if (value === "code") {
    if (arg === undefined) {
      return (item: Item) =>
        !uncached.has(item.id) && blockFacts(item.blocks).types.has("code") === expected;
    }
    const language = resolveCodeLanguage(arg) ?? arg.trim().toLowerCase();
    return (item: Item) =>
      !uncached.has(item.id) && blockFacts(item.blocks).codeLanguages.has(language) === expected;
  }
  return (item: Item) =>
    !uncached.has(item.id) && blockFacts(item.blocks).types.has(value) === expected;
}

export function pageFilterPredicate(
  filters: readonly PageQueryFilter[],
  uncached: ReadonlySet<string>,
  updatedAt?: (id: string) => number | undefined,
) {
  const tests = filters.map(({ key, value, arg }) => {
    if (key === "tag") {
      const tag = value.toLowerCase();
      return (item: Item) => item.tags.some((t) => t.toLowerCase() === tag);
    }
    if (key === "is") return (item: Item) => (value === "locked" ? item.locked : item.favorite);
    if (key === "has" || key === "no") {
      return blockFilterTest(key, value, arg, uncached);
    }
    const date = localDay(value);
    if (!date) return () => false;
    const boundary = key === "from" ? date.getTime() : date.setDate(date.getDate() + 1);
    return (item: Item) => {
      const time = updatedAt?.(item.id);
      return (
        time !== undefined &&
        !uncached.has(item.id) &&
        (key === "from" ? time >= boundary : time < boundary)
      );
    };
  });
  return (item: Item) => tests.every((test) => test(item));
}
