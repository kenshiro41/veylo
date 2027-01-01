import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { MUTATOR_RUNTIME_FILTER, patchMutatorRuntimeSource } from "./cli";

const cliScript = resolve(import.meta.dir, "cli.ts");
const repoRoot = resolve(import.meta.dir, "../..");

describe("mutator cli compatibility wrapper", () => {
  test("matches mutator-vitest runtime paths on POSIX and Windows", () => {
    expect(MUTATOR_RUNTIME_FILTER.test("/repo/node_modules/@mizchi/mutator-vitest/dist/runtime.js")).toBe(
      true,
    );
    expect(MUTATOR_RUNTIME_FILTER.test("C:\\repo\\node_modules\\@mizchi\\mutator-vitest\\src\\runtime.ts")).toBe(
      true,
    );
    expect(MUTATOR_RUNTIME_FILTER.test("/repo/node_modules/@mizchi/mutator-vitest/dist/setup.js")).toBe(
      false,
    );
  });

  test("replaces findPackageJSON import from node:module with createRequire fallback", () => {
    const original = [
      'import { findPackageJSON } from "node:module";',
      'export const pkg = findPackageJSON("vitest", import.meta.url);',
    ].join("\n");
    const patched = patchMutatorRuntimeSource(original);
    expect(patched).not.toContain('import { findPackageJSON } from "node:module"');
    expect(patched).toContain('import { createRequire } from "node:module";');
    expect(patched).toContain("const findPackageJSON = (specifier, parent) => {");
    expect(patched).toContain('export const pkg = findPackageJSON("vitest", import.meta.url);');
  });

  test("leaves runtime sources without findPackageJSON import unchanged", () => {
    const original = 'import { createRequire } from "node:module";\nexport const ok = true;\n';
    expect(patchMutatorRuntimeSource(original)).toBe(original);
  });

  test("invokes @mizchi/mutator CLI entrypoint with --help", () => {
    const result = Bun.spawnSync([process.execPath, "--bun", cliScript, "--help"], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("mutator");
  });
});
