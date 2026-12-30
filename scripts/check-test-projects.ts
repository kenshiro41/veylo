import { relative } from "node:path";
import { createVitest } from "vitest/node";
import {
  browserIncludes,
  browserNonIsolated,
  nodeIncludes,
  nodeNonIsolated,
  nodeTestPatterns,
} from "./vitest-projects";

const root = process.cwd();
const expand = (patterns: string[]) =>
  new Set(patterns.flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: root })]));

const nodeFiles = expand(nodeIncludes);
const nodeOnly = expand(nodeTestPatterns);
const browserFiles = expand(browserIncludes);
for (const path of nodeOnly) browserFiles.delete(path);

function assertOptIn(paths: string[], eligible: Set<string>) {
  const seen = new Set<string>();
  for (const path of paths) {
    if (!eligible.has(path) || seen.has(path)) throw new Error(`Invalid opt-in: ${path}`);
    seen.add(path);
  }
}

assertOptIn(nodeNonIsolated, nodeFiles);
assertOptIn(browserNonIsolated, browserFiles);

const expected = new Map<string, string>();
for (const path of nodeFiles)
  expected.set(path, nodeNonIsolated.includes(path) ? "node" : "node-isolated");
for (const path of browserFiles) {
  if (expected.has(path)) throw new Error(`Overlapping environments: ${path}`);
  expected.set(path, browserNonIsolated.includes(path) ? "browser-packages" : "browser");
}

// Keep this inventory independent of the project includes so missing globs are visible.
for (const path of expand(["apps/web/src/**/*.test.{ts,tsx}"])) {
  if (!expected.has(path)) throw new Error(`Unassigned Web test: ${path}`);
}

const vitest = await createVitest({ config: "vite.config.ts", watch: false });
try {
  const seen = new Set<string>();
  for (const spec of await vitest.globTestSpecifications()) {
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
  console.log(`Verified ${seen.size} Vitest files: each assigned exactly once`);
} finally {
  await vitest.close();
}
