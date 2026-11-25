import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const sourceFiles = new Bun.Glob("{apps/*/src,packages/*/src,tests,scripts}/**/*.{ts,tsx}");
const kebabCase = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const invalid = new Set<string>();

for (const path of sourceFiles.scanSync({ cwd: root })) {
  if (path.startsWith("apps/web/src/routes/")) continue;
  const segments = path.split("/");
  segments.pop();
  for (const [index, segment] of segments.entries()) {
    if (!kebabCase.test(segment)) invalid.add(segments.slice(0, index + 1).join("/"));
  }
}

for (const path of [...invalid].sort()) console.error(`Invalid directory name: ${path}`);
if (invalid.size) process.exitCode = 1;
