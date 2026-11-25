import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

test("all mutation targets still match the current implementation", () => {
  const result = Bun.spawnSync([process.execPath, "scripts/mutation-test.ts", "--check"], {
    cwd: resolve(import.meta.dir, ".."),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect({ code: result.exitCode, error: result.stderr.toString() }).toEqual({
    code: 0,
    error: "",
  });
  expect(result.stdout.toString()).toMatch(/^Validated [1-9]\d* mutation targets\n$/u);
});

test.each([
  ["not found", "a.order - b.order", "if (seen.has(item.id)) continue;"],
  ["ambiguous", "a.order - b.order\na.order - b.order", "a.order - b.order"],
])("a target that is %s fails preflight without writing results", async (reason, source, target) => {
  const root = await mkdtemp(resolve(tmpdir(), "veylo-mutation-"));
  const file = resolve(root, "packages/core/src/index.ts");
  try {
    await mkdir(resolve(root, "packages/core/src"), { recursive: true });
    await Bun.write(file, source);
    const result = Bun.spawnSync(
      [process.execPath, resolve(import.meta.dir, "mutation-test.ts"), "--check"],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(`in packages/core/src/index.ts: ${target}`);
    expect(result.stderr.toString()).toContain(reason);
    expect(await Bun.file(file).text()).toBe(source);
    expect(existsSync(resolve(root, "mutation-results"))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
