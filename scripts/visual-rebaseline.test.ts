import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expectedVisualBaselines,
  rebaselineVisualSnapshots,
  verifyBaselines,
} from "./visual-rebaseline";

function populateBaselines(directory: string, content = "ok") {
  mkdirSync(directory, { recursive: true });
  for (const file of expectedVisualBaselines()) {
    writeFileSync(join(directory, file), content);
  }
}

describe("visual-rebaseline", () => {
  test("verifies complete baseline set and rejects missing or unexpected files", async () => {
    const root = await mkdtemp(join(tmpdir(), "veylo-visual-verify-"));
    try {
      const complete = join(root, "complete");
      populateBaselines(complete);
      expect(() => verifyBaselines(complete)).not.toThrow();

      const extra = join(root, "extra");
      populateBaselines(extra);
      writeFileSync(join(extra, "extra.png"), "x");
      expect(() => verifyBaselines(extra)).toThrow("Visual baseline set is incomplete or unexpected");

      const incomplete = join(root, "incomplete");
      mkdirSync(incomplete, { recursive: true });
      writeFileSync(join(incomplete, "environment.json"), "{}");
      expect(() => verifyBaselines(incomplete)).toThrow(
        "Visual baseline set is incomplete or unexpected",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("replaces existing baselines atomically and cleans up staging directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "veylo-visual-swap-"));
    try {
      const baseline = join(root, "snapshots");
      populateBaselines(baseline, "old");

      const commands: string[][] = [];
      rebaselineVisualSnapshots({
        root,
        baseline,
        run(command, env) {
          commands.push(command);
          if (env.VEYLO_VISUAL_BASELINE_DIR) populateBaselines(env.VEYLO_VISUAL_BASELINE_DIR, "new");
        },
      });

      expect(commands).toEqual([
        ["bun", "run", "build"],
        ["bun", "run", "test:preview", "--project=visual", "--update-snapshots=all"],
      ]);
      expect(readFileSync(join(baseline, "environment.json"), "utf8")).toBe("new");
      expect(readdirSync(root).filter((name) => name.startsWith(".visual-baselines-"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("preserves existing baselines when verification fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "veylo-visual-fail-"));
    try {
      const baseline = join(root, "snapshots");
      populateBaselines(baseline, "old");

      expect(() =>
        rebaselineVisualSnapshots({
          root,
          baseline,
          run(_command, env) {
            if (env.VEYLO_VISUAL_BASELINE_DIR) {
              mkdirSync(env.VEYLO_VISUAL_BASELINE_DIR, { recursive: true });
              writeFileSync(join(env.VEYLO_VISUAL_BASELINE_DIR, "environment.json"), "{}");
            }
          },
        }),
      ).toThrow("Visual baseline set is incomplete or unexpected");

      expect(readFileSync(join(baseline, "environment.json"), "utf8")).toBe("old");
      expect(readdirSync(root).filter((name) => name.startsWith(".visual-baselines-"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rolls back previous baselines if promoting the new baseline directory fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "veylo-visual-rollback-"));
    try {
      const baseline = join(root, "snapshots");
      populateBaselines(baseline, "old");

      let renameCalls = 0;
      expect(() =>
        rebaselineVisualSnapshots({
          root,
          baseline,
          run(_command, env) {
            if (env.VEYLO_VISUAL_BASELINE_DIR) populateBaselines(env.VEYLO_VISUAL_BASELINE_DIR, "new");
          },
          rename(oldPath, newPath) {
            renameCalls++;
            if (renameCalls === 2) throw new Error("Simulated rename failure");
            renameSync(oldPath, newPath);
          },
        }),
      ).toThrow("Simulated rename failure");

      expect(existsSync(baseline)).toBe(true);
      expect(readFileSync(join(baseline, "environment.json"), "utf8")).toBe("old");
      expect(readdirSync(root).filter((name) => name.startsWith(".visual-baselines-"))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
