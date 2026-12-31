import * as v from "valibot";
import { idSchema, requireValue } from "@veylo/shared";
import { checkedObject } from "@veylo/shared/validation";
export type { ItemRepository } from "./repository";
export const itemSchema = checkedObject({
  id: idSchema,
  kind: v.literal("notes"),
  title: v.pipe(v.string(), v.maxLength(300)),
  icon: v.pipe(v.string(), v.maxLength(16)),
  tags: v.pipe(
    v.array(v.pipe(v.string(), v.maxLength(40, "タグ名は40文字以内で入力してください。"))),
    v.maxLength(
      20,
      "タグは1ページにつき20個まで登録できます。不要なタグを削除してから追加してください。",
    ),
  ),
  parentId: v.nullable(idSchema),
  favorite: v.boolean(),
  template: v.optional(v.literal(true)),
  locked: v.optional(v.boolean(), false),
  order: v.optional(v.pipe(v.number(), v.finite()), 0),
  blocks: v.pipe(v.array(v.unknown()), v.maxLength(10000)),
});
export type Item = v.InferOutput<typeof itemSchema>;
export function createItem(parentId: string | null = null): Item {
  return {
    id: crypto.randomUUID(),
    kind: "notes",
    title: "無題のページ",
    icon: "📄",
    tags: [],
    parentId,
    favorite: false,
    locked: false,
    order: 0,
    blocks: [],
  };
}
export const pageMetadata = checkedObject(v.omit(itemSchema.pipe[1], ["blocks"]).entries);
export function compareOrder(a: Item, b: Item) {
  return a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
function findChainRoot(
  start: Item,
  pages: ReadonlyMap<string, Item>,
  visited: Set<string>,
): string | undefined {
  const path = new Map<string, number>();
  const chain: Item[] = [];
  let current = start;
  let rootId: string | undefined;
  while (!visited.has(current.id)) {
    const cycle = path.get(current.id);
    if (cycle !== undefined) {
      // Independent CRDT parent fields can form cycles; every device projects the same root.
      rootId = chain.slice(cycle).reduce((id, page) => (page.id < id ? page.id : id), current.id);
      break;
    }
    path.set(current.id, chain.length);
    chain.push(current);
    if (!current.parentId) break;
    const parent = pages.get(current.parentId);
    if (!parent) {
      rootId = current.id;
      break;
    }
    current = parent;
  }
  for (const page of chain) visited.add(page.id);
  return rootId;
}
export function pageHierarchy(items: Item[]) {
  const pages = new Map(items.map((item) => [item.id, item]));
  const visited = new Set<string>();
  const roots = new Set<string>();
  for (const item of items) {
    const rootId = findChainRoot(item, pages, visited);
    if (rootId !== undefined) roots.add(rootId);
  }
  return items.map((item) => (roots.has(item.id) ? { ...item, parentId: null } : item));
}
export function orderedPages(items: Item[]) {
  const children = new Map<string | null, Item[]>();
  for (const item of items) {
    const siblings = children.get(item.parentId) ?? [];
    siblings.push(item);
    children.set(item.parentId, siblings);
  }
  for (const [parent, siblings] of children) {
    if (siblings.length > 1) children.set(parent, siblings.toSorted(compareOrder));
  }
  const result: Item[] = [];
  const seen = new Set<string>();
  const append = (roots: Item[]) => {
    const pending = roots.toReversed();
    while (pending.length) {
      const item = requireValue(pending.pop());
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      result.push(item);
      const descendants = children.get(item.id);
      if (!descendants) continue;
      for (let index = descendants.length - 1; index >= 0; index--) {
        pending.push(descendants[index]);
      }
    }
  };
  append(children.get(null) ?? []);
  if (seen.size < items.length) {
    append(items.filter((item) => !seen.has(item.id)).toSorted(compareOrder));
  }
  return result;
}
function insertionOrder(previous: number | undefined, next: number | undefined) {
  return previous === undefined
    ? requireValue(next) - 1
    : next === undefined
      ? previous + 1
      : previous + (next - previous) / 2;
}
function isBetween(order: number, previous: number | undefined, next: number | undefined) {
  return (
    Number.isFinite(order) &&
    (previous === undefined || order > previous) &&
    (next === undefined || order < next)
  );
}
export function reorderPages(
  items: Item[],
  id: string,
  targetId: string,
  placement: "before" | "after",
) {
  const target = items.find((page) => page.id === targetId);
  if (!target || id === targetId) return [];
  let item: Item | undefined;
  // Only the neighbour on the insertion side matters unless ranks are exhausted.
  const after = placement === "after";
  const direction = after ? 1 : -1;
  let neighbour: Item | undefined;
  for (const page of items) {
    if (page.id === id) item ??= page;
    if (page.parentId !== target.parentId || direction * compareOrder(page, target) <= 0) continue;
    if (!neighbour || direction * compareOrder(page, neighbour) < 0) neighbour = page;
  }
  if (!item || neighbour === item) return [];
  if (item.parentId !== target.parentId) throw new Error("同じ階層のページに移動してください");
  const previous = after ? target.order : neighbour?.order;
  const next = after ? neighbour?.order : target.order;
  const order = insertionOrder(previous, next);
  if (isBetween(order, previous, next)) return [{ ...item, order }];

  const siblings = items
    .filter((page) => page.parentId === target.parentId && page.id !== id)
    .toSorted(compareOrder);
  siblings.splice(siblings.indexOf(target) + Number(after), 0, item);
  return siblings.flatMap((page, rank) => (page.order === rank ? [] : [{ ...page, order: rank }]));
}
export function assertParent(item: Item, items: Item[]) {
  if (!item.parentId) return;
  const pages = new Map<string, Item>();
  for (const page of items) if (!pages.has(page.id)) pages.set(page.id, page);
  const seen = new Set([item.id]);
  let parent: string | null = item.parentId;
  while (parent) {
    if (seen.has(parent)) throw new Error("ページを循環させることはできません");
    seen.add(parent);
    const next = pages.get(parent);
    if (!next) throw new Error("親ページが見つかりません");
    parent = next.parentId;
  }
}
