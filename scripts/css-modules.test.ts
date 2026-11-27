import { resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { scopedCssName } from "../apps/web/css-modules";

test("production names are short, stable across environments and checkout paths", () => {
  const roots = [resolve("client-build"), resolve("ssr-build"), resolve("rebuild")];
  const names = roots.map((root) =>
    scopedCssName(root, true)("loading", resolve(root, "src/ui/loading.module.css")),
  );
  expect(names[0]).toMatch(/^_[A-Za-z0-9_-]{6}$/u);
  expect(new Set(names).size).toBe(1);
});

test("same local class in different modules has different names", () => {
  const root = resolve("web");
  const name = scopedCssName(root, true);
  const first = name("loading", resolve(root, "src/a/loading.module.css"));
  expect(name("loading", resolve(root, "src/b/loading.module.css"))).not.toBe(first);
  expect(name("ready", resolve(root, "src/a/loading.module.css"))).not.toBe(first);
  expect(name("loading", resolve(root, "src/a/loading.module.css"))).toBe(first);
});

test("development names include the filename and local class", () => {
  const root = resolve("web");
  const name = scopedCssName(root, false);
  expect(name("loading", resolve(root, "src/loading.module.css"))).toMatch(
    /^loading__loading__[A-Za-z0-9_-]{6}$/u,
  );
});

test("production naming rejects an actual six-character hash collision", () => {
  const root = resolve("web");
  const name = scopedCssName(root, true);
  const file = resolve(root, "src/loading.module.css");
  expect(name("class171608", file)).toBe("_6BAbjC");
  expect(() => name("class189108", file)).toThrow("CSS Modules class collision");
});
