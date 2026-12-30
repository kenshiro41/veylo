import type { Item } from "@veylo/core";
import { requireValue } from "@veylo/shared";
import { markdownName } from "./page-markdown";

export type MarkdownRange = "page" | "subtree" | "workspace";

export function markdownPaths(items: readonly Item[], selected: string, range: MarkdownRange) {
  const pages = new Map(items.map((item) => [item.id, item]));
  const root = requireValue(pages.get(selected));
  const paths = new Map<string, string>();
  if (range === "page") return paths.set(selected, markdownName(root) + ".md");

  const children = groupChildren(pages);
  const pending = range === "workspace" ? (children.get(null) ?? []) : [root];
  for (const item of pending) {
    if (paths.has(item.id)) throw new Error("ページ階層が循環しています");
    const parent = item.parentId && paths.get(item.parentId);
    const path = (parent ? parent.slice(0, -3) + "/" : "") + markdownName(item) + ".md";
    if (paths.size >= 1000 || new TextEncoder().encode(path).length >= 4096) throw new RangeError();
    paths.set(item.id, path);
    for (const child of children.get(item.id) ?? []) pending.push(child);
  }
  if (range === "workspace" && paths.size !== items.length) throw new Error("ページ階層が不正です");
  return paths;
}

function groupChildren(pages: Map<string, Item>) {
  const children = new Map<string | null, Item[]>();
  for (const item of pages.values()) {
    const parent = item.parentId && pages.has(item.parentId) ? item.parentId : null;
    const siblings = children.get(parent);
    if (siblings) siblings.push(item);
    else children.set(parent, [item]);
  }
  return children;
}
