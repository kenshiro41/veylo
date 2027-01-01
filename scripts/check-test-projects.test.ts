import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  assertOptIn,
  buildExpectedProjects,
  verifyDiscoveredSpecs,
  type ProjectInventoryInput,
} from "./check-test-projects";

function validInventory(): ProjectInventoryInput {
  return {
    nodeFiles: ["apps/api/src/a.test.ts", "apps/web/src/server.test.ts"],
    nodeOnly: ["apps/web/src/server.test.ts"],
    browserFiles: [
      "apps/web/src/server.test.ts",
      "apps/web/src/ui/app.test.tsx",
      "packages/core/src/item.test.ts",
    ],
    nodeNonIsolated: ["apps/api/src/a.test.ts"],
    browserNonIsolated: ["packages/core/src/item.test.ts"],
    webTests: ["apps/web/src/server.test.ts", "apps/web/src/ui/app.test.tsx"],
  };
}

describe("check-test-projects", () => {
  test("assigns node, node-isolated, browser, and browser-packages projects accurately", () => {
    const expected = buildExpectedProjects(validInventory());
    expect([...expected.entries()]).toEqual([
      ["apps/api/src/a.test.ts", "node"],
      ["apps/web/src/server.test.ts", "node-isolated"],
      ["apps/web/src/ui/app.test.tsx", "browser"],
      ["packages/core/src/item.test.ts", "browser-packages"],
    ]);
  });

  test("rejects unknown or duplicate opt-in entries", () => {
    expect(() => assertOptIn(["missing.test.ts"], new Set(["a.test.ts"]))).toThrow(
      "Invalid opt-in: missing.test.ts",
    );
    expect(() => assertOptIn(["a.test.ts", "a.test.ts"], new Set(["a.test.ts"]))).toThrow(
      "Invalid opt-in: a.test.ts",
    );
  });

  test("rejects overlapping node and browser environments", () => {
    const input = validInventory();
    input.nodeOnly = [];
    expect(() => buildExpectedProjects(input)).toThrow(
      "Overlapping environments: apps/web/src/server.test.ts",
    );
  });

  test("rejects unassigned web tests", () => {
    const input = validInventory();
    input.webTests = [...input.webTests, "apps/web/src/orphan.test.ts"];
    expect(() => buildExpectedProjects(input)).toThrow(
      "Unassigned Web test: apps/web/src/orphan.test.ts",
    );
  });

  test("verifies discovered specs including chromium project suffix", () => {
    const root = "/repo";
    const expected = buildExpectedProjects(validInventory());
    const count = verifyDiscoveredSpecs(root, expected, [
      { moduleId: resolve(root, "apps/api/src/a.test.ts"), project: { name: "node" } },
      { moduleId: resolve(root, "apps/web/src/server.test.ts"), project: { name: "node-isolated" } },
      {
        moduleId: resolve(root, "apps/web/src/ui/app.test.tsx"),
        project: { name: "browser (chromium)" },
      },
      {
        moduleId: resolve(root, "packages/core/src/item.test.ts"),
        project: { name: "browser-packages (chromium)" },
      },
    ]);
    expect(count).toBe(4);
  });

  test("rejects unexpected, duplicate, wrong-project, missing, and empty specs", () => {
    const root = "/repo";
    const expected = new Map([["a.test.ts", "node"]]);

    expect(() =>
      verifyDiscoveredSpecs(root, expected, [
        { moduleId: resolve(root, "unknown.test.ts"), project: { name: "node" } },
      ]),
    ).toThrow("Unexpected or duplicate test: unknown.test.ts");

    expect(() =>
      verifyDiscoveredSpecs(root, expected, [
        { moduleId: resolve(root, "a.test.ts"), project: { name: "node" } },
        { moduleId: resolve(root, "a.test.ts"), project: { name: "node" } },
      ]),
    ).toThrow("Unexpected or duplicate test: a.test.ts");

    expect(() =>
      verifyDiscoveredSpecs(root, expected, [
        { moduleId: resolve(root, "a.test.ts"), project: { name: "browser" } },
      ]),
    ).toThrow("Wrong project for a.test.ts: browser; expected node");

    expect(() => verifyDiscoveredSpecs(root, expected, [])).toThrow("Missing tests: a.test.ts");

    expect(() => verifyDiscoveredSpecs(root, new Map(), [])).toThrow("No Vitest files discovered");
  });
});
