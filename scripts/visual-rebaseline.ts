import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const baseline = join(root, "tests/e2e/ui-visual.spec.ts-snapshots");
const staging = mkdtempSync(join(dirname(baseline), ".visual-baselines-"));
const next = join(staging, "next");
const previous = join(staging, "previous");

function run(command: string[], env = process.env) {
  const result = Bun.spawnSync(command, {
    cwd: root,
    env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  if (result.exitCode !== 0) throw new Error(`Visual baseline generation failed: ${result.exitCode}`);
}

function verifyBaselines() {
  const expected = ["environment.json"];
  for (const screen of ["gate", "editor"]) {
    for (const layout of ["desktop", "mobile"]) {
      for (const theme of ["light", "dark"]) {
        expected.push(`${screen}-${layout}-${theme}-chromium-linux.png`);
      }
    }
  }
  if (JSON.stringify(readdirSync(next).toSorted()) !== JSON.stringify(expected.toSorted())) {
    throw new Error("Visual baseline set is incomplete or unexpected");
  }
}

try {
  run(["bun", "run", "build"]);
  run(
    ["bun", "run", "test:e2e", "tests/e2e/ui-visual.spec.ts", "--update-snapshots=all"],
    {
      ...process.env,
      VEYLO_PWA_TEST: "1",
      VEYLO_UI_VISUAL: "1",
      VEYLO_VISUAL_BASELINE_DIR: next,
    },
  );
  verifyBaselines();
  if (existsSync(baseline)) renameSync(baseline, previous);
  try {
    renameSync(next, baseline);
  } catch (error) {
    if (existsSync(previous)) renameSync(previous, baseline);
    throw error;
  }
} finally {
  if (existsSync(baseline) || !existsSync(previous)) {
    rmSync(staging, { recursive: true, force: true });
  }
}
