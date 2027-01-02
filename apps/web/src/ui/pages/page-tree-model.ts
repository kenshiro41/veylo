import { compareOrder, type Item } from "@veylo/core";

export type PageTreeNode = {
  item: Item;
  depth: number;
  hasChildren: boolean;
  isLastSibling: boolean;
  ancestorLines: readonly boolean[];
};

type PageTreeModel = {
  pages: Item[];
  nodes: PageTreeNode[];
  pageById: Map<string, Item>;
  childrenByParent: Map<string | null, Item[]>;
};

function groupChildren(items: readonly Item[]): {
  pageById: Map<string, Item>;
  childrenByParent: Map<string | null, Item[]>;
} {
  const pageById = new Map<string, Item>();
  const childrenByParent = new Map<string | null, Item[]>();
  for (const item of items) {
    pageById.set(item.id, item);
    const siblings = childrenByParent.get(item.parentId);
    if (siblings) siblings.push(item);
    else childrenByParent.set(item.parentId, [item]);
  }
  for (const [parent, siblings] of childrenByParent) {
    if (siblings.length > 1) childrenByParent.set(parent, siblings.toSorted(compareOrder));
  }
  return { pageById, childrenByParent };
}

function appendSubtree(
  roots: readonly Item[],
  initialDepth: number,
  state: {
    childrenByParent: Map<string | null, Item[]>;
    seen: Set<string>;
    pages: Item[];
    nodes: PageTreeNode[];
  },
): void {
  const pending: {
    item: Item;
    depth: number;
    isLastSibling: boolean;
    ancestorLines: readonly boolean[];
  }[] = [];
  const initialAncestorLines = Array.from({ length: Math.max(0, initialDepth - 1) }, () => false);
  for (let index = roots.length - 1; index >= 0; index--) {
    pending.push({
      item: roots[index],
      depth: initialDepth,
      isLastSibling: index === roots.length - 1,
      ancestorLines: initialAncestorLines,
    });
  }
  while (pending.length) {
    const entry = pending.pop();
    if (!entry || state.seen.has(entry.item.id)) continue;
    state.seen.add(entry.item.id);
    const descendants = state.childrenByParent.get(entry.item.id);
    const hasChildren = Boolean(descendants && descendants.length > 0);
    state.pages.push(entry.item);
    state.nodes.push({
      item: entry.item,
      depth: entry.depth,
      hasChildren,
      isLastSibling: entry.isLastSibling,
      ancestorLines: entry.ancestorLines,
    });
    if (!descendants) continue;
    const childAncestorLines =
      entry.depth === 0 ? [] : [...entry.ancestorLines, !entry.isLastSibling];
    for (let index = descendants.length - 1; index >= 0; index--) {
      pending.push({
        item: descendants[index],
        depth: entry.depth + 1,
        isLastSibling: index === descendants.length - 1,
        ancestorLines: childAncestorLines,
      });
    }
  }
}

function ancestorDepth(item: Item, pageById: ReadonlyMap<string, Item>): number {
  const ids = new Set<string>();
  let parent = item.parentId;
  while (parent && parent !== item.id && !ids.has(parent)) {
    const page = pageById.get(parent);
    if (!page) break;
    ids.add(parent);
    parent = page.parentId;
  }
  return ids.size;
}

export function buildPageTree(items: readonly Item[]): PageTreeModel {
  const { pageById, childrenByParent } = groupChildren(items);
  const pages: Item[] = [];
  const nodes: PageTreeNode[] = [];
  const seen = new Set<string>();
  const state = { childrenByParent, seen, pages, nodes };
  appendSubtree(childrenByParent.get(null) ?? [], 0, state);

  if (seen.size < items.length) {
    const remaining = items.filter((item) => !seen.has(item.id)).toSorted(compareOrder);
    for (const root of remaining) {
      if (!seen.has(root.id)) {
        appendSubtree([root], ancestorDepth(root, pageById), state);
      }
    }
  }

  return { pages, nodes, pageById, childrenByParent };
}

export function siblingTargets(model: PageTreeModel, id: string): { prev?: Item; next?: Item } {
  const item = model.pageById.get(id);
  if (!item) return {};
  const siblings = model.childrenByParent.get(item.parentId);
  if (!siblings) return {};
  const index = siblings.findIndex((page) => page.id === id);
  if (index < 0) return {};
  return { prev: siblings[index - 1], next: siblings[index + 1] };
}

function filterCollapsedNodes(
  nodes: readonly PageTreeNode[],
  collapsed: ReadonlySet<string>,
): PageTreeNode[] {
  const result: PageTreeNode[] = [];
  let hiddenAboveDepth: number | null = null;
  for (const node of nodes) {
    if (hiddenAboveDepth !== null) {
      if (node.depth > hiddenAboveDepth) continue;
      hiddenAboveDepth = null;
    }
    result.push(node);
    if (node.hasChildren && collapsed.has(node.item.id)) {
      hiddenAboveDepth = node.depth;
    }
  }
  return result;
}

function filterMatchingNodes(
  nodes: readonly PageTreeNode[],
  options: {
    search: string;
    favorites: boolean;
    tags: string[];
    matchesSearch: (item: Item, search: string) => boolean;
  },
): PageTreeNode[] {
  const { search, favorites, tags, matchesSearch } = options;
  const result: PageTreeNode[] = [];
  for (const node of nodes) {
    const { item } = node;
    if (favorites && !item.favorite) continue;
    if (!tags.every((tag) => item.tags.includes(tag))) continue;
    if (search && !matchesSearch(item, search)) continue;
    result.push(node);
  }
  return result;
}

export function filterVisibleNodes(
  model: PageTreeModel,
  options: {
    search: string;
    favorites: boolean;
    tags: string[];
    collapsed: ReadonlySet<string>;
    matchesSearch: (item: Item, search: string) => boolean;
  },
): readonly PageTreeNode[] {
  const { search, favorites, tags, collapsed, matchesSearch } = options;
  const filtering = Boolean(search || tags.length || favorites);
  if (!filtering) {
    return collapsed.size === 0 ? model.nodes : filterCollapsedNodes(model.nodes, collapsed);
  }
  return filterMatchingNodes(model.nodes, { search, favorites, tags, matchesSearch });
}
