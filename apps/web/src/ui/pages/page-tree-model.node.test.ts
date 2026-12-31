import { expect, it } from "vite-plus/test";
import { buildPageTree, filterVisibleNodes, siblingTargets } from "@/ui/pages/page-tree-model";
import { createItem, orderedPages, type Item } from "@veylo/core";

function makePage(title: string, order: number, parentId: string | null = null): Item {
  return { ...createItem(parentId), title, order };
}

it("builds tree matching orderedPages order, depth, hasChildren, orphans, and cycles", () => {
  const rootB = makePage("Root B", 2);
  const rootA = makePage("Root A", 1);
  const childA1 = makePage("Child A1", 1, rootA.id);
  const childA0 = makePage("Child A0", 0, rootA.id);
  const grandA0 = makePage("Grand A0", 0, childA0.id);
  const orphan = makePage("Orphan", 3, "missing-parent");
  const cycleA = makePage("Cycle A", 4);
  const cycleB = { ...makePage("Cycle B", 5, cycleA.id) };
  cycleA.parentId = cycleB.id;

  const items = [rootB, grandA0, childA1, rootA, orphan, childA0, cycleB, cycleA];
  const tree = buildPageTree(items);

  expect(tree.pages.map((p) => p.id)).toStrictEqual(orderedPages(items).map((p) => p.id));
  expect(
    tree.nodes.map((n) => ({
      title: n.item.title,
      depth: n.depth,
      hasChildren: n.hasChildren,
    })),
  ).toStrictEqual([
    { title: "Root A", depth: 0, hasChildren: true },
    { title: "Child A0", depth: 1, hasChildren: true },
    { title: "Grand A0", depth: 2, hasChildren: false },
    { title: "Child A1", depth: 1, hasChildren: false },
    { title: "Root B", depth: 0, hasChildren: false },
    { title: "Orphan", depth: 0, hasChildren: false },
    { title: "Cycle A", depth: 1, hasChildren: true },
    { title: "Cycle B", depth: 2, hasChildren: true },
  ]);
  expect(tree.pageById.get(grandA0.id)).toBe(grandA0);
  expect(tree.pageById.size).toBe(items.length);
});

it("resolves siblingTargets for first, middle, last, nested, and missing items", () => {
  const root1 = makePage("Root 1", 0);
  const root2 = makePage("Root 2", 1);
  const root3 = makePage("Root 3", 2);
  const child1 = makePage("Child 1", 0, root1.id);
  const child2 = makePage("Child 2", 1, root1.id);
  const tree = buildPageTree([root3, child2, root1, child1, root2]);

  expect(siblingTargets(tree, root1.id)).toStrictEqual({ prev: undefined, next: root2 });
  expect(siblingTargets(tree, root2.id)).toStrictEqual({ prev: root1, next: root3 });
  expect(siblingTargets(tree, root3.id)).toStrictEqual({ prev: root2, next: undefined });
  expect(siblingTargets(tree, child1.id)).toStrictEqual({ prev: undefined, next: child2 });
  expect(siblingTargets(tree, child2.id)).toStrictEqual({ prev: child1, next: undefined });
  expect(siblingTargets(tree, "unknown")).toStrictEqual({});
});

const matchAll = () => true;

it("filters collapsed subtrees in linear pass and ignores collapse while filtering", () => {
  const rootA = { ...makePage("Root A", 0), tags: ["work"] };
  const childA = { ...makePage("Child A", 0, rootA.id), favorite: true, tags: ["work"] };
  const grandA = { ...makePage("Grand A", 0, childA.id), favorite: true, tags: ["personal"] };
  const rootB = makePage("Root B", 1);
  const tree = buildPageTree([rootA, childA, grandA, rootB]);

  expect(
    filterVisibleNodes(tree, {
      search: "",
      favorites: false,
      tags: [],
      collapsed: new Set(),
      matchesSearch: matchAll,
    }),
  ).toBe(tree.nodes);

  expect(
    filterVisibleNodes(tree, {
      search: "",
      favorites: false,
      tags: [],
      collapsed: new Set([rootA.id]),
      matchesSearch: matchAll,
    }).map((n) => n.item.title),
  ).toStrictEqual(["Root A", "Root B"]);

  expect(
    filterVisibleNodes(tree, {
      search: "",
      favorites: false,
      tags: [],
      collapsed: new Set([childA.id]),
      matchesSearch: matchAll,
    }).map((n) => n.item.title),
  ).toStrictEqual(["Root A", "Child A", "Root B"]);

  expect(
    filterVisibleNodes(tree, {
      search: "grand",
      favorites: true,
      tags: ["personal"],
      collapsed: new Set([rootA.id, childA.id]),
      matchesSearch: (item, query) => item.title.toLowerCase().includes(query),
    }).map((n) => n.item.title),
  ).toStrictEqual(["Grand A"]);
});
