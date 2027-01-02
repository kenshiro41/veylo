import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const sourceGlobs = [
  new Bun.Glob("apps/*/src/**/*.{ts,tsx}"),
  new Bun.Glob("packages/*/src/**/*.{ts,tsx}"),
  new Bun.Glob("tests/**/*.{ts,tsx}"),
  new Bun.Glob("scripts/**/*.{ts,tsx}"),
];
const cssModuleGlobs = [
  new Bun.Glob("apps/*/src/**/*.module.css"),
  new Bun.Glob("packages/*/src/**/*.module.css"),
];
const kebabCase = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

export const MAX_CSS_MODULE_LINES = 500;

export type OversizedCssModule = {
  path: string;
  lines: number;
};

export function findInvalidDirectories(root: string): string[] {
  const invalid = new Set<string>();
  for (const glob of sourceGlobs) {
    for (const path of glob.scanSync({ cwd: root })) {
      if (path.startsWith("apps/web/src/routes/")) continue;
      const segments = path.split("/");
      segments.pop();
      for (const [index, segment] of segments.entries()) {
        if (!kebabCase.test(segment)) invalid.add(segments.slice(0, index + 1).join("/"));
      }
    }
  }
  return [...invalid].sort();
}

export function findOversizedCssModules(
  root: string,
  maxLines = MAX_CSS_MODULE_LINES,
): OversizedCssModule[] {
  const oversized: OversizedCssModule[] = [];
  for (const glob of cssModuleGlobs) {
    for (const path of glob.scanSync({ cwd: root })) {
      const content = readFileSync(resolve(root, path), "utf8");
      const lines = content === "" ? 0 : content.replace(/\r?\n$/u, "").split(/\r?\n/u).length;
      if (lines > maxLines) oversized.push({ path, lines });
    }
  }
  return oversized.sort((a, b) => a.path.localeCompare(b.path));
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const invalid = findInvalidDirectories(root);
  for (const path of invalid) console.error(`Invalid directory name: ${path}`);
  const oversizedCss = findOversizedCssModules(root);
  for (const { path, lines } of oversizedCss) {
    console.error(
      `CSS module exceeds ${MAX_CSS_MODULE_LINES} lines (${lines} lines): ${path}`,
    );
  }
  if (invalid.length || oversizedCss.length) process.exitCode = 1;
}
