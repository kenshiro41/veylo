import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { measureWebAssets } from "./measure-web-assets";

const scriptPath = resolve(import.meta.dir, "measure-web-assets.ts");

describe("measure-web-assets", () => {
  test("measures JS and CSS asset sizes and stage diffs including URL-encoded paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "veylo-assets-ok-"));
    try {
      const assetsDir = join(root, "assets");
      await mkdir(join(assetsDir, "chunks"), { recursive: true });
      await Bun.write(join(assetsDir, "main.js"), "console.log('initial');\n");
      await Bun.write(join(assetsDir, "chunks/editor chunk.js"), "export const editor = 1;\n");
      await Bun.write(join(assetsDir, "app.css"), "body { margin: 0; }\n");
      await Bun.write(join(assetsDir, "ignore.txt"), "not measured\n");

      const summary = measureWebAssets(assetsDir);
      expect(summary.assets.map((asset) => asset.file)).toEqual([
        "app.css",
        "chunks/editor chunk.js",
        "main.js",
      ]);
      expect(summary.totals.map((entry) => entry.extension)).toEqual([".js", ".css"]);
      expect(summary.totals[0].raw).toBe(
        "console.log('initial');\n".length + "export const editor = 1;\n".length,
      );
      expect(summary.totals[1].raw).toBe("body { margin: 0; }\n".length);
      expect(summary.stages).toBeUndefined();

      const initialReport = join(root, "initial.json");
      const editorReport = join(root, "editor.json");
      await Bun.write(
        initialReport,
        JSON.stringify({ viewport: 1440, stage: "initial", assets: ["/main.js", "/main.js", "/app.css"] }),
      );
      await Bun.write(
        editorReport,
        JSON.stringify({
          viewport: 1440,
          stage: "editor",
          assets: ["/main.js", "/app.css", "/chunks/editor%20chunk.js"],
        }),
      );

      const staged = measureWebAssets(assetsDir, initialReport, editorReport);
      expect(staged.stages?.viewport).toBe(1440);
      expect(staged.stages?.initial.files).toEqual(["main.js", "app.css"]);
      expect(staged.stages?.editorJourney.files).toEqual(["main.js", "app.css", "chunks/editor chunk.js"]);
      expect(staged.stages?.additional.files).toEqual(["chunks/editor chunk.js"]);

      const cli = Bun.spawnSync([process.execPath, scriptPath, assetsDir, initialReport, editorReport], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(cli.exitCode).toBe(0);
      expect(JSON.parse(cli.stdout.toString())).toEqual(staged);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects empty builds, incomplete reports, mismatched stages/viewports, and missing assets", async () => {
    const root = await mkdtemp(join(tmpdir(), "veylo-assets-err-"));
    try {
      const emptyDir = join(root, "empty");
      await mkdir(emptyDir, { recursive: true });
      expect(() => measureWebAssets(emptyDir)).toThrow("No JS or CSS assets found. Build first.");

      const assetsDir = join(root, "assets");
      await mkdir(assetsDir, { recursive: true });
      await Bun.write(join(assetsDir, "main.js"), "export {};\n");

      const initialReport = join(root, "initial.json");
      const wrongViewport = join(root, "wrong-viewport.json");
      const missingAsset = join(root, "missing-asset.json");
      await Bun.write(
        initialReport,
        JSON.stringify({ viewport: 1280, stage: "initial", assets: ["/main.js"] }),
      );
      await Bun.write(
        wrongViewport,
        JSON.stringify({ viewport: 390, stage: "editor", assets: ["/main.js"] }),
      );
      await Bun.write(
        missingAsset,
        JSON.stringify({ viewport: 1280, stage: "editor", assets: ["/ghost.js"] }),
      );

      expect(() => measureWebAssets(assetsDir, initialReport)).toThrow(
        "Provide both initial and editor asset reports",
      );
      expect(() => measureWebAssets(assetsDir, initialReport, wrongViewport)).toThrow(
        "Expected initial and editor reports for the same viewport",
      );
      expect(() => measureWebAssets(assetsDir, initialReport, missingAsset)).toThrow(
        "Reported asset is missing from the build: /ghost.js",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
