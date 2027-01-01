import { resolve } from "node:path";

const sourceGlobs = [
  new Bun.Glob("apps/*/src/**/*.{ts,tsx}"),
  new Bun.Glob("packages/*/src/**/*.{ts,tsx}"),
  new Bun.Glob("tests/**/*.{ts,tsx}"),
  new Bun.Glob("scripts/**/*.{ts,tsx}"),
];
const kebabCase = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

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

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const invalid = findInvalidDirectories(root);
  for (const path of invalid) console.error(`Invalid directory name: ${path}`);
  if (invalid.length) process.exitCode = 1;
}
