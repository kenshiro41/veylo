const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
import { strict as assert } from "node:assert";
import { type Item, assertParent, orderedPages } from "../packages/core/src/index";
function pages(count: number, nested: boolean): Item[] {
  return Array.from({ length: count }, (_, i) => ({
    id: id(i),
    kind: "notes",
    title: "Page",
    icon: "📄",
    tags: [],
    parentId: nested && i + 1 < count ? id(i + 1) : null,
    favorite: false,
    locked: false,
    order: (i * 7919) % count,
    blocks: [],
  }));
}
function measure(action: () => void) {
  for (let i = 0; i < 3; i++) action();
  const samples = Array.from({ length: 9 }, () => {
    const start = performance.now();
    action();
    return performance.now() - start;
  });
  return Number(samples.toSorted((a, b) => a - b)[4].toFixed(3));
}
for (const count of [1000, 10000]) {
  const nested = pages(count, true);
  const flat = pages(count, false);
  const parentMs = measure(() => assertParent(nested[0], nested));
  const directChild = { ...nested[0], parentId: nested[count - 1].id };
  const directParentMs = measure(() => assertParent(directChild, nested));
  const nestedOrderMs = measure(() => {
    const ordered = orderedPages(nested);
    assert.equal(ordered.length, count);
    assert.equal(ordered[0], nested.at(-1));
    assert.equal(ordered.at(-1), nested[0]);
  });
  const flatOrderMs = measure(() => {
    const ordered = orderedPages(flat);
    assert.equal(ordered.length, count);
    assert.equal(ordered[0], flat[0]);
  });
  console.log(
    JSON.stringify({ count, parentMs, directParentMs, nestedOrderMs, flatOrderMs }) + "\n",
  );
}
