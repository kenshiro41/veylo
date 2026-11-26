import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const checkScript = resolve(import.meta.dir, "check.ts");

test("all 104 mutation targets and accepted equivalents match the current implementation", () => {
  const result = Bun.spawnSync([process.execPath, checkScript], {
    cwd: resolve(import.meta.dir, "../.."),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect({ code: result.exitCode, error: result.stderr.toString() }).toEqual({
    code: 0,
    error: "",
  });
  expect(result.stdout.toString()).toBe("Validated 104 mutation targets\n");
});

test.each([
  ["not found", "export const x = a.order - b.order;\n", "if (seen.has(item.id)) continue;"],
  [
    "ambiguous",
    "export const x = a.order - b.order;\nexport const y = a.order - b.order;\n",
    "a.order - b.order",
  ],
])("a target that is %s fails preflight without writing results", async (reason, source, target) => {
  const root = await mkdtemp(resolve(tmpdir(), "veylo-mutator-check-"));
  const file = resolve(root, "packages/core/src/index.ts");
  try {
    await mkdir(resolve(root, "packages/core/src"), { recursive: true });
    await Bun.write(file, source);
    const result = Bun.spawnSync([process.execPath, checkScript], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(`in packages/core/src/index.ts: ${target}`);
    expect(result.stderr.toString()).toContain(reason);
    expect(await Bun.file(file).text()).toBe(source);
    expect(existsSync(resolve(root, ".mutator"))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
