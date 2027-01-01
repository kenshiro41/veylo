import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { emittedNames, readMappings, verifyCssBuild } from "./verify-css-build";

const scriptPath = resolve(import.meta.dir, "verify-css-build.ts");

async function writeBuildFixture(
  root: string,
  name: string,
  options: {
    auditLines: string[];
    css?: string;
    js?: string;
  },
) {
  const dir = join(root, name);
  const clientDir = join(dir, "client");
  const auditPath = join(dir, "audit.ndjson");
  await mkdir(clientDir, { recursive: true });
  await Bun.write(auditPath, options.auditLines.join("\n") + "\n");
  if (options.css !== undefined) await Bun.write(join(clientDir, "app.css"), options.css);
  if (options.js !== undefined) await Bun.write(join(clientDir, "app.js"), options.js);
  return { auditPath, clientDir };
}

describe("verify-css-build", () => {
  test("verifies identical deterministic builds and outputs JSON via CLI", async () => {
    const root = await mkdtemp(join(tmpdir(), "veylo-css-verify-ok-"));
    try {
      const auditLines = [
        JSON.stringify({ identity: "src/ui/loading.module.css:loading", scoped: "_Load01" }),
        JSON.stringify({ identity: "src/ui/button.module.css:root", scoped: "_Btn002" }),
      ];
      const css = "._Load01{display:flex}._Btn002{color:red}";
      const js = 'const a="_Load01",b="_Btn002";';
      const first = await writeBuildFixture(root, "first", { auditLines, css, js });
      const second = await writeBuildFixture(root, "second", { auditLines, css, js });

      const verified = verifyCssBuild(
        first.auditPath,
        first.clientDir,
        second.auditPath,
        second.clientDir,
      );
      expect(verified.mappings).toEqual([
        ["src/ui/button.module.css:root", "_Btn002"],
        ["src/ui/loading.module.css:loading", "_Load01"],
      ]);
      expect(verified.emitted).toEqual([
        { identity: "src/ui/button.module.css:root", css: true, js: true },
        { identity: "src/ui/loading.module.css:loading", css: true, js: true },
      ]);

      const cli = Bun.spawnSync(
        [process.execPath, scriptPath, first.auditPath, first.clientDir, second.auditPath, second.clientDir],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(cli.exitCode).toBe(0);
      expect(JSON.parse(cli.stdout.toString())).toEqual(verified);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects collisions, inconsistent mappings, and invalid scoped names", async () => {
    const root = await mkdtemp(join(tmpdir(), "veylo-css-verify-map-"));
    try {
      const collision = join(root, "collision.ndjson");
      await Bun.write(
        collision,
        [
          JSON.stringify({ identity: "a.module.css:root", scoped: "_Same01" }),
          JSON.stringify({ identity: "b.module.css:root", scoped: "_Same01" }),
        ].join("\n"),
      );
      expect(() => readMappings(collision)).toThrow("Cross-environment collision");

      const inconsistent = join(root, "inconsistent.ndjson");
      await Bun.write(
        inconsistent,
        [
          JSON.stringify({ identity: "a.module.css:root", scoped: "_One001" }),
          JSON.stringify({ identity: "a.module.css:root", scoped: "_Two002" }),
        ].join("\n"),
      );
      expect(() => readMappings(inconsistent)).toThrow("Inconsistent CSS class");

      const malformed = join(root, "malformed.ndjson");
      await Bun.write(malformed, JSON.stringify({ identity: "a.module.css:root", scoped: "bad" }));
      expect(() => readMappings(malformed)).toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects missing artifacts, mismatched builds, and missing loading class", async () => {
    const root = await mkdtemp(join(tmpdir(), "veylo-css-verify-err-"));
    try {
      const emptyDir = join(root, "empty");
      await mkdir(emptyDir, { recursive: true });
      expect(() => emittedNames(emptyDir, [])).toThrow("Missing client build artifacts");

      const baseLines = [
        JSON.stringify({ identity: "src/ui/loading.module.css:loading", scoped: "_Load01" }),
      ];
      const diffLines = [
        JSON.stringify({ identity: "src/ui/loading.module.css:loading", scoped: "_Load02" }),
      ];
      const first = await writeBuildFixture(root, "first", {
        auditLines: baseLines,
        css: "._Load01{}",
        js: '"_Load01"',
      });
      const secondDiffMap = await writeBuildFixture(root, "second-map", {
        auditLines: diffLines,
        css: "._Load02{}",
        js: '"_Load02"',
      });
      expect(() =>
        verifyCssBuild(first.auditPath, first.clientDir, secondDiffMap.auditPath, secondDiffMap.clientDir),
      ).toThrow("CSS mappings differ across independent builds");

      const secondDiffEmit = await writeBuildFixture(root, "second-emit", {
        auditLines: baseLines,
        css: "._Other1{}",
        js: '"_Load01"',
      });
      expect(() =>
        verifyCssBuild(first.auditPath, first.clientDir, secondDiffEmit.auditPath, secondDiffEmit.clientDir),
      ).toThrow("Emitted CSS module class usage differs across builds");

      const noLoading = await writeBuildFixture(root, "no-loading", {
        auditLines: baseLines,
        css: "._Other1{}",
        js: '"_Other1"',
      });
      expect(() =>
        verifyCssBuild(noLoading.auditPath, noLoading.clientDir, noLoading.auditPath, noLoading.clientDir),
      ).toThrow("Loading class missing from client CSS or JS");

      const missingArgs = Bun.spawnSync([process.execPath, scriptPath], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(missingArgs.exitCode).not.toBe(0);
      expect(missingArgs.stderr.toString()).toContain("Usage: verify-css-build.ts");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
