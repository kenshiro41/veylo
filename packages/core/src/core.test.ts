import * as v from "valibot";
import { expect, it } from "vite-plus/test";
import type { Item } from "./index";
import {
  assertParent,
  createItem,
  itemSchema,
  pageHierarchy,
  orderedPages,
  reorderPages,
} from "./index";

function chainParents(pages: Item[]) {
  pages.forEach((page, i) => {
    page.parentId = pages[i + 1]?.id ?? null;
  });
}

function applyChanges(pages: Item[], changes: Item[]) {
  return pages.map((page) => changes.find((change) => change.id === page.id) ?? page);
}

function expandExpectedChild(expected: Item[], parent: Item, child: Item) {
  return expected.flatMap((page) => (page === parent ? [page.id, child.id] : [page.id]));
}

it("projects every three-page parent graph to the same forest in either input order", () => {
  const base = [createItem(), createItem(), createItem()];
  const parents = [null, ...base.map((page) => page.id)];
  for (let graph = 0; graph < 64; graph++) {
    const pages = base.map((page, i) => ({
      ...page,
      parentId: parents[Math.floor(graph / 4 ** i) % 4],
    }));
    const before = structuredClone(pages);
    const forward = pageHierarchy(pages);
    expect(pageHierarchy(pages.toReversed()).toReversed()).toStrictEqual(forward);
    for (const page of forward) expect(() => assertParent(page, forward)).not.toThrow();
    expect(pages).toStrictEqual(before);
  }
});

it("keeps orphaned pages and handles ten thousand nested parents without recursion", () => {
  const orphan = createItem(crypto.randomUUID());
  expect(pageHierarchy([orphan])).toStrictEqual([{ ...orphan, parentId: null }]);
  const pages = Array.from({ length: 10_000 }, () => createItem());
  chainParents(pages);
  expect(pageHierarchy(pages)).toStrictEqual(pages);
});
it("creates notes and rejects retired item types", () => {
  expect(v.parse(itemSchema, createItem())).toMatchObject({
    kind: "notes",
    title: "無題のページ",
    blocks: [],
  });
  expect(v.safeParse(itemSchema, { ...createItem(), kind: "passwords" }).success).toBe(false);
});
it("keeps old notes compatible and orders pages with their descendants", () => {
  const { order: _order, ...legacy } = createItem();
  expect(v.parse(itemSchema, legacy).order).toBe(0);
  const a = { ...createItem(), order: 0 };
  const b = { ...createItem(), order: 1 };
  const child = createItem(a.id);
  expect(orderedPages([b, child, a]).map((page) => page.id)).toStrictEqual([a.id, child.id, b.id]);
  const changes = reorderPages([a, child, b], b.id, a.id, "before");
  expect(changes).toHaveLength(1);
  expect(orderedPages([a, child, changes[0]]).map((page) => page.id)).toStrictEqual([
    b.id,
    a.id,
    child.id,
  ]);
  expect(() => reorderPages([a, child], a.id, child.id, "before")).toThrow("同じ階層");
  expect(reorderPages([a, b], b.id, a.id, "after")).toStrictEqual([]);
});
it("renumbers only when adjacent positions cannot hold another page", () => {
  const a = { ...createItem(), order: 0 };
  const b = { ...createItem(), order: 0 };
  const last = { ...createItem(), order: 2 };
  const initial = orderedPages([a, b, last]);
  const changes = reorderPages(initial, last.id, initial[1].id, "before");
  const next = applyChanges(initial, changes);
  expect(orderedPages(next).map((page) => page.id)).toStrictEqual([
    initial[0].id,
    last.id,
    initial[1].id,
  ]);
  expect(new Set(next.map((page) => page.order)).size).toBe(3);
  expect(a.order).toBe(0);
  const adjacent = [{ ...a, order: 1 }, { ...b, order: 1 + Number.EPSILON }, last];
  const precise = reorderPages(adjacent, last.id, b.id, "before");
  expect(orderedPages(applyChanges(adjacent, precise)).map((page) => page.id)).toStrictEqual([
    a.id,
    last.id,
    b.id,
  ]);
});
it("rejects cycles and missing parents", () => {
  const a = createItem();
  const b = createItem(a.id);
  expect(() => assertParent({ ...a, parentId: b.id }, [a, b])).toThrow(
    "ページを循環させることはできません",
  );
  expect(() => assertParent({ ...a, parentId: crypto.randomUUID() }, [a])).toThrow(
    "親ページが見つかりません",
  );
});

it("creates independent defaults and accepts valid multi-level parents", () => {
  const root = createItem();
  const child = createItem(root.id);
  const grandchild = createItem(child.id);
  expect(root.id).not.toBe(child.id);
  expect(root).toMatchObject({
    parentId: null,
    icon: "📄",
    tags: [],
    favorite: false,
    locked: false,
    order: 0,
  });
  root.tags.push("root only");
  expect(child.tags).toStrictEqual([]);
  expect(() => assertParent(root, [root, child])).not.toThrow();
  expect(() => assertParent(grandchild, [root, child])).not.toThrow();
  expect(() => assertParent({ ...root, parentId: root.id }, [root])).toThrow("循環");
});

it.for([
  ["titles over 300 characters", { title: "a".repeat(301) }],
  ["icons over 16 characters", { icon: "a".repeat(17) }],
  ["more than 20 tags", { tags: Array(21).fill("tag") }],
  ["tags over 40 characters", { tags: ["a".repeat(41)] }],
  ["more than 10000 blocks", { blocks: Array(10001).fill(null) }],
  ["positive infinite order", { order: Infinity }],
  ["negative infinite order", { order: -Infinity }],
  ["NaN order", { order: NaN }],
  ["undefined parents", { parentId: undefined }],
  ["null titles", { title: null }],
  ["undefined titles", { title: undefined }],
  ["null tags", { tags: null }],
  ["null blocks", { blocks: null }],
  ["non-boolean locked", { locked: "yes" }],
] as const)("rejects %s", ([_description, change]) => {
  expect(v.safeParse(itemSchema, { ...createItem(), ...change }).success).toBe(false);
});

it("accepts exact limits, empty content, and negative finite ordering", () => {
  const item = {
    ...createItem(),
    title: "a".repeat(300),
    icon: "a".repeat(16),
    tags: Array(20).fill("a".repeat(40)),
    blocks: Array(10000).fill(null),
    order: -Number.MAX_VALUE,
  };
  expect(v.parse(itemSchema, item)).toStrictEqual(item);
  expect(v.parse(itemSchema, { ...createItem(), title: "", icon: "" }).title).toBe("");
});

it("orders orphaned and cyclic input once per page without changing the input", () => {
  const a = { ...createItem(), order: 1 };
  const b = { ...createItem(a.id), order: 2 };
  a.parentId = b.id;
  const orphan = { ...createItem(crypto.randomUUID()), order: 0 };
  const snapshot = structuredClone([b, a, orphan]);
  expect(orderedPages([])).toStrictEqual([]);
  expect(orderedPages([b, a, orphan]).map((item) => item.id)).toStrictEqual([
    orphan.id,
    a.id,
    b.id,
  ]);
  expect([b, a, orphan]).toStrictEqual(snapshot);
});

it("breaks equal ordering ties by ID regardless of input order", () => {
  const a = { ...createItem(), id: "B0000000-0000-4000-8000-000000000001" };
  const b = { ...createItem(), id: "a0000000-0000-4000-8000-000000000002" };
  expect(orderedPages([b, a])).toStrictEqual([a, b]);
});

it("validates and orders ten thousand ancestors without changing their content", () => {
  const pages = Array.from({ length: 10000 }, () => createItem());
  chainParents(pages);
  const before = structuredClone(pages);
  expect(() => assertParent(pages[0], pages)).not.toThrow();
  expect(orderedPages(pages)).toStrictEqual(pages.toReversed());
  expect(pages).toStrictEqual(before);
  expect(() => assertParent({ ...pages[pages.length - 1], parentId: pages[0].id }, pages)).toThrow(
    "循環",
  );
});

it("keeps rooted descendants ahead of orphan and cycle fallback groups", () => {
  const root = { ...createItem(), order: 10 };
  const child = { ...createItem(root.id), order: -1 };
  const orphan = { ...createItem(crypto.randomUUID()), order: 0 };
  const a = { ...createItem(), order: 1 };
  const b = { ...createItem(a.id), order: 2 };
  a.parentId = b.id;
  expect(orderedPages([b, child, orphan, root, a])).toStrictEqual([root, child, orphan, a, b]);
});

it("uses the first matching parent and still rejects a missing ancestor", () => {
  const root = createItem();
  const child = createItem(root.id);
  const duplicate = { ...root, parentId: child.id };
  expect(() => assertParent(child, [root, duplicate, child])).not.toThrow();
  expect(() => assertParent(child, [duplicate, root, child])).toThrow("循環");
  expect(() => assertParent(child, [{ ...root, parentId: crypto.randomUUID() }, child])).toThrow(
    "親ページが見つかりません",
  );
});

it("treats missing pages and moves onto themselves as no-ops", () => {
  const a = createItem();
  expect(reorderPages([a], a.id, a.id, "before")).toStrictEqual([]);
  expect(reorderPages([a], "missing", a.id, "after")).toStrictEqual([]);
  expect(reorderPages([a], a.id, "missing", "before")).toStrictEqual([]);
});

it.for([
  [0, 3, "after"],
  [3, 1, "before"],
] as const)(
  "changes only the moved page when ordinary siblings leave room (%i -> %i %s)",
  ([source, target, placement]) => {
    const pages = [0, 1, 2, 3].map((order) => ({ ...createItem(), order }));
    const changes = reorderPages(pages, pages[source].id, pages[target].id, placement);
    expect(changes).toHaveLength(1);
    expect(changes[0].id).toBe(pages[source].id);
    expect({ ...changes[0], order: pages[source].order }).toStrictEqual(pages[source]);
  },
);

function expectedMove(pages: Item[], source: Item, target: Item, placement: "before" | "after") {
  const expected = [...pages];
  if (source !== target) {
    expected.splice(expected.indexOf(source), 1);
    expected.splice(expected.indexOf(target) + Number(placement === "after"), 0, source);
  }
  return expected;
}

// Exhaustive finite-domain properties need no random seed or additional dependency.
it.for([
  [0, 1, 2, 3],
  [0, 0, 0, 0],
  [-Number.MAX_VALUE, 0, Number.EPSILON, Number.MAX_VALUE],
])("preserves the sequence and descendants for every move: %j", (orders) => {
  const pages = orders.map((order, i) => ({
    ...createItem(),
    order,
    id: `00000000-0000-4000-8000-00000000000${i}`,
  }));
  const child = createItem(pages[1].id);
  const input = [...pages.toReversed(), child];
  const snapshot = structuredClone(input);
  for (const source of pages) {
    for (const target of pages) {
      for (const placement of ["before", "after"] as const) {
        const changes = reorderPages(input, source.id, target.id, placement);
        const expected = expectedMove(pages, source, target, placement);
        const result = orderedPages(applyChanges(input, changes));
        expect(result.map((page) => page.id)).toStrictEqual(
          expandExpectedChild(expected, pages[1], child),
        );
        expect(changes.every((change) => Number.isFinite(change.order))).toBe(true);
        expect(input).toStrictEqual(snapshot);
      }
    }
  }
});
