import { relative } from "node:path";
import { createVitest } from "vitest/node";
import {
  browserIncludes,
  browserNonIsolated,
  nodeIncludes,
  nodeNonIsolated,
  nodeTestPatterns,
} from "./vitest-projects";

export interface ProjectInventoryInput {
  nodeFiles: Iterable<string>;
  nodeOnly: Iterable<string>;
  browserFiles: Iterable<string>;
  nodeNonIsolated: string[];
  browserNonIsolated: string[];
  webTests: Iterable<string>;
}

export interface DiscoveredTestSpec {
  moduleId: string;
  project: { name: string };
}

export function expandGlobPatterns(root: string, patterns: string[]): Set<string> {
  return new Set(patterns.flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: root })]));
}

export function assertOptIn(paths: string[], eligible: Set<string>): void {
  const seen = new Set<string>();
  for (const path of paths) {
    if (!eligible.has(path) || seen.has(path)) throw new Error(`Invalid opt-in: ${path}`);
    seen.add(path);
  }
}

export function buildExpectedProjects(input: ProjectInventoryInput): Map<string, string> {
  const nodeFiles = new Set(input.nodeFiles);
  const browserFiles = new Set(input.browserFiles);
  for (const path of input.nodeOnly) browserFiles.delete(path);

  assertOptIn(input.nodeNonIsolated, nodeFiles);
  assertOptIn(input.browserNonIsolated, browserFiles);

  const expected = new Map<string, string>();
  for (const path of nodeFiles)
    expected.set(path, input.nodeNonIsolated.includes(path) ? "node" : "node-isolated");
  for (const path of browserFiles) {
    if (expected.has(path)) throw new Error(`Overlapping environments: ${path}`);
    expected.set(path, input.browserNonIsolated.includes(path) ? "browser-packages" : "browser");
  }

  // Keep this inventory independent of the project includes so missing globs are visible.
  for (const path of input.webTests) {
    if (!expected.has(path)) throw new Error(`Unassigned Web test: ${path}`);
  }

  return expected;
}

export function verifyDiscoveredSpecs(
  root: string,
  expected: Map<string, string>,
  specs: Iterable<DiscoveredTestSpec>,
): number {
  const seen = new Set<string>();
  for (const spec of specs) {
    const path = relative(root, spec.moduleId).replaceAll("\\", "/");
    const project = expected.get(path);
    if (!project || seen.has(path)) throw new Error(`Unexpected or duplicate test: ${path}`);
    const name = spec.project.name;
    if (name !== project && name !== `${project} (chromium)`)
      throw new Error(`Wrong project for ${path}: ${name}; expected ${project}`);
    seen.add(path);
  }
  const missing = [...expected.keys()].filter((path) => !seen.has(path));
  if (missing.length) throw new Error(`Missing tests: ${missing.join(", ")}`);
  if (!seen.size) throw new Error("No Vitest files discovered");
  return seen.size;
}

if (import.meta.main) {
  const root = process.cwd();
  const expected = buildExpectedProjects({
    nodeFiles: expandGlobPatterns(root, nodeIncludes),
    nodeOnly: expandGlobPatterns(root, nodeTestPatterns),
    browserFiles: expandGlobPatterns(root, browserIncludes),
    nodeNonIsolated,
    browserNonIsolated,
    webTests: expandGlobPatterns(root, ["apps/web/src/**/*.test.{ts,tsx}"]),
  });

  const vitest = await createVitest({ config: "vite.config.ts", watch: false });
  try {
    const count = verifyDiscoveredSpecs(root, expected, await vitest.globTestSpecifications());
    console.log(`Verified ${count} Vitest files: each assigned exactly once`);
  } finally {
    await vitest.close();
  }
}
