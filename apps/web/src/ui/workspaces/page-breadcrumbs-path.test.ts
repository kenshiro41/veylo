import { expect, it } from "vite-plus/test";
import { createPagePathSelector } from "@/ui/workspaces/page-breadcrumbs-path";
import { createItem } from "@veylo/core";

it("reuses the hierarchy index for unchanged items and page selection changes", () => {
  const root = { ...createItem(), title: "Root" };
  const child = { ...createItem(root.id), title: "Child" };
  const items = [root, child];
  let reads = 0;
  Object.defineProperty(items, "0", {
    get() {
      reads++;
      return root;
    },
  });
  const select = createPagePathSelector();
  const path = select({ items, selected: child.id });
  expect(path.map((page) => page.title)).toStrictEqual(["Root", "Child"]);
  reads = 0;
  expect(select({ items, selected: child.id })).toBe(path);
  expect(select({ items, selected: root.id }).map((page) => page.title)).toStrictEqual(["Root"]);
  expect(reads).toBe(0);
});

it("preserves the path through body updates and refreshes it when hierarchy metadata changes", () => {
  const root = { ...createItem(), title: "Root" };
  const child = { ...createItem(root.id), title: "Child" };
  const select = createPagePathSelector();
  const path = select({ items: [root, child], selected: child.id });
  const edited = { ...child, blocks: [{ type: "paragraph", content: "Changed body" }] };
  expect(select({ items: [root, edited], selected: child.id })).toBe(path);
  expect(
    select({ items: [{ ...root, title: "Renamed" }, edited], selected: child.id }).map(
      (page) => page.title,
    ),
  ).toStrictEqual(["Renamed", "Child"]);
  expect(
    select({ items: [root, { ...edited, parentId: null }], selected: child.id }).map(
      (page) => page.title,
    ),
  ).toStrictEqual(["Child"]);
  expect(select({ items: [], selected: null })).toStrictEqual([]);
});
