import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const SCREENS = [
  "gate",
  "editor",
  "locked-editor",
  "quick-open",
  "settings",
  "history",
  "trash",
  "offline",
  "unlock",
  "recovery-error",
  "conflicts",
  "not-found",
] as const;

export function expectedVisualBaselines(): string[] {
  const expected = ["environment.json"];
  for (const screen of SCREENS) {
    for (const layout of ["desktop", "mobile"]) {
      for (const theme of ["light", "dark"]) {
        expected.push(`${screen}-${layout}-${theme}-chromium-linux.png`);
      }
    }
  }
  return expected.toSorted();
}

export function verifyBaselines(directory: string): void {
  const actual = readdirSync(directory).toSorted();
  if (JSON.stringify(actual) !== JSON.stringify(expectedVisualBaselines())) {
    throw new Error("Visual baseline set is incomplete or unexpected");
  }
}

export interface RebaselineOptions {
  root: string;
  baseline?: string;
  run?: (command: string[], env: NodeJS.ProcessEnv) => void;
  rename?: (oldPath: string, newPath: string) => void;
}

function defaultRun(root: string, command: string[], env: NodeJS.ProcessEnv): void {
  const result = Bun.spawnSync(command, {
    cwd: root,
    env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  if (result.exitCode !== 0) throw new Error(`Visual baseline generation failed: ${result.exitCode}`);
}

export function rebaselineVisualSnapshots(options: RebaselineOptions): void {
  const baseline = options.baseline ?? join(options.root, "tests/visual/ui-visual.spec.ts-snapshots");
  const run = options.run ?? ((command, env) => defaultRun(options.root, command, env));
  const rename = options.rename ?? renameSync;
  const staging = mkdtempSync(join(dirname(baseline), ".visual-baselines-"));
  const next = join(staging, "next");
  const previous = join(staging, "previous");

  try {
    run(["bun", "run", "build"], process.env);
    run(
      ["bun", "run", "test:preview", "--project=visual", "--update-snapshots=all"],
      {
        ...process.env,
        VEYLO_VISUAL_BASELINE_DIR: next,
      },
    );
    verifyBaselines(next);
    if (existsSync(baseline)) rename(baseline, previous);
    try {
      rename(next, baseline);
    } catch (error) {
      if (existsSync(previous)) rename(previous, baseline);
      throw error;
    }
  } finally {
    if (existsSync(baseline) || !existsSync(previous)) {
      rmSync(staging, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) {
  rebaselineVisualSnapshots({ root: resolve(import.meta.dir, "..") });
}
