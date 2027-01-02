import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  findInvalidDirectories,
  findOversizedCssModules,
  MAX_CSS_MODULE_LINES,
} from "./check-structure";

const repoRoot = resolve(import.meta.dir, "..");

async function writeFixtureFiles(root: string, files: string[]) {
  for (const file of files) {
    const target = join(root, file);
    await mkdir(resolve(target, ".."), { recursive: true });
    await Bun.write(target, "export const ok = true;\n");
  }
}

describe("check-structure", () => {
  test("passes on kebab-case directories and ignores apps/web/src/routes", async () => {
    const root = await mkdtemp(join(tmpdir(), "veylo-structure-ok-"));
    try {
      await writeFixtureFiles(root, [
        "apps/web/src/ui/page-tree/index.tsx",
        "apps/web/src/routes/$pageId/index.tsx",
        "packages/core/src/v2-sync/item.ts",
        "scripts/mutator/plugin.ts",
        "tests/e2e/basic.ts",
      ]);
      expect(findInvalidDirectories(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reports non-kebab-case directory segments sorted without duplicates", async () => {
    const root = await mkdtemp(join(tmpdir(), "veylo-structure-bad-"));
    try {
      await writeFixtureFiles(root, [
        "apps/web/src/BadDir/a.ts",
        "apps/web/src/BadDir/b.ts",
        "packages/core/src/my_util/index.ts",
        "scripts/CamelCase/run.ts",
      ]);
      expect(findInvalidDirectories(root)).toEqual([
        "apps/web/src/BadDir",
        "packages/core/src/my_util",
        "scripts/CamelCase",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reports CSS modules exceeding the line limit sorted by path", async () => {
    const root = await mkdtemp(join(tmpdir(), "veylo-structure-css-"));
    try {
      const makeCss = (lines: number) => Array.from({ length: lines }, (_, i) => `.c${i} {}`).join("\n") + "\n";
      await mkdir(join(root, "apps/web/src/ui"), { recursive: true });
      await Bun.write(join(root, "apps/web/src/ui/ok.module.css"), makeCss(5));
      await Bun.write(join(root, "apps/web/src/ui/zeta.module.css"), makeCss(6));
      await Bun.write(join(root, "apps/web/src/ui/alpha.module.css"), makeCss(8));
      await Bun.write(join(root, "apps/web/src/ui/global.css"), makeCss(20));
      expect(findOversizedCssModules(root, 5)).toEqual([
        { path: "apps/web/src/ui/alpha.module.css", lines: 8 },
        { path: "apps/web/src/ui/zeta.module.css", lines: 6 },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("succeeds on the repository itself", () => {
    expect(findInvalidDirectories(repoRoot)).toEqual([]);
    expect(findOversizedCssModules(repoRoot, MAX_CSS_MODULE_LINES)).toEqual([]);
  });
});
