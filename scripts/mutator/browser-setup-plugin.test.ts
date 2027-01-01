import { describe, expect, test } from "bun:test";
import { mutatorBrowserSetupPlugin } from "./browser-setup-plugin";

function loadId(id: string): string | undefined {
  const plugin = mutatorBrowserSetupPlugin();
  const load = plugin.load;
  if (typeof load !== "function") throw new Error("Expected load hook function");
  const result = load.call({} as never, id, { rawId: id, attributes: {}, phase: "load" } as never);
  return typeof result === "string" ? result : undefined;
}

describe("mutatorBrowserSetupPlugin", () => {
  test("configures pre-enforcement plugin metadata", () => {
    const plugin = mutatorBrowserSetupPlugin();
    expect(plugin.name).toBe("veylo:mutator-browser-setup");
    expect(plugin.enforce).toBe("pre");
  });

  test.each([
    "/repo/node_modules/@mizchi/mutator-vitest/dist/setup.js",
    "/repo/node_modules/@mizchi/mutator-vitest/src/setup.ts?v=12345",
    "C:\\repo\\node_modules\\@mizchi\\mutator-vitest\\dist\\setup.js",
    "@mizchi/mutator-vitest/dist/setup.js",
  ])("replaces Node-coupled setup module for %s with browser-safe code", (id) => {
    const code = loadId(id);
    expect(code).toBeDefined();
    expect(code).toContain('from "vite-plus/test"');
    expect(code).toContain('inject("mutator")');
    expect(code).toContain("globalThis[GLOBAL] = ns;");
    expect(code).not.toContain("node:fs");
    expect(code).not.toContain("node:module");
    expect(code).not.toContain("node:path");
    expect(code).not.toContain("node:url");
  });

  test.each([
    "/repo/node_modules/@mizchi/mutator-vitest/dist/runtime.js",
    "/repo/apps/web/src/setup.ts",
    "/repo/node_modules/@mizchi/mutator-vitest/dist/setup.mjs",
    "",
  ])("leaves unrelated module %s untouched", (id) => {
    expect(loadId(id)).toBeUndefined();
  });
});
