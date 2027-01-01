import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { findInvalidDirectories } from "./check-structure";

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

  test("succeeds on the repository itself", () => {
    expect(findInvalidDirectories(repoRoot)).toEqual([]);
  });
});
