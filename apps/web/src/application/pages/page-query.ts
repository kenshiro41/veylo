import { type Item } from "@veylo/core";
import { attachmentIds } from "./attachment-ids";

type Filter = { key: string; value: string };

function localDay(value: string) {
  const date = new Date(value + "T00:00:00");
  return date.getFullYear() === Number(value.slice(0, 4)) &&
    date.getMonth() + 1 === Number(value.slice(5, 7)) &&
    date.getDate() === Number(value.slice(8))
    ? date
    : undefined;
}

export function parsePageQuery(query: string) {
  const filters: Filter[] = [];
  const pattern =
    /(?<!\S)(tag:"(?:\\.|[^"\\])+"|tag:[^"\s]\S*|is:(?:favorite|locked)|(?:has|no):attachment|(?:from|to):\d{4}-\d{2}-\d{2})(?=\s|$)/giu;
  const search = query.replace(pattern, (token) => {
    const colon = token.indexOf(":");
    const key = token.slice(0, colon).toLowerCase();
    const raw = token.slice(colon + 1);
    if ((key === "from" || key === "to") && !localDay(raw)) return token;
    const value = raw.startsWith('"') ? raw.slice(1, -1).replace(/\\(["\\])/gu, "$1") : raw;
    filters.push({ key, value: key === "tag" ? value : value.toLowerCase() });
    return "";
  });
  return { search: filters.length ? search.trim().replace(/\s+/gu, " ") : query, filters };
}

export function pageFilterPredicate(
  filters: readonly Filter[],
  uncached: ReadonlySet<string>,
  updatedAt?: (id: string) => number | undefined,
) {
  const tests = filters.map(({ key, value }) => {
    if (key === "tag") {
      const tag = value.toLowerCase();
      return (item: Item) => item.tags.some((t) => t.toLowerCase() === tag);
    }
    if (key === "is") return (item: Item) => (value === "locked" ? item.locked : item.favorite);
    if (key === "has" || key === "no") {
      return (item: Item) =>
        !uncached.has(item.id) && attachmentIds(item.blocks).size > 0 === (key === "has");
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
