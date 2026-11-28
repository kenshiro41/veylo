import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const snapshots = "tests/e2e/ui-visual.spec.ts-snapshots";
const image = "veylo-visual:local";
const mode = process.argv[2];
if (mode !== undefined && mode !== "update" && mode !== "rebaseline") {
  throw new Error("Unknown visual test mode");
}

function run(args: string[]) {
  const result = Bun.spawnSync(args, {
    cwd: root,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  if (result.exitCode !== 0) throw new Error(`${args[0]} failed (${result.exitCode})`);
}

function stageSource(directory: string) {
  const result = Bun.spawnSync(
    ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: root, stderr: "inherit" },
  );
  if (result.exitCode !== 0) throw new Error("Cannot list project files");
  for (const path of new Set(result.stdout.toString().split("\0").filter(Boolean))) {
    const source = join(root, path);
    if (!existsSync(source)) continue;
    if (!lstatSync(source).isFile()) throw new Error(`Expected regular project file: ${path}`);
    const target = join(directory, path);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(source, target);
  }
}

function publishBaselines(directory: string) {
  const source = join(directory, snapshots);
  const expected = ["environment.json"];
  for (const screen of ["gate", "editor"]) {
    for (const layout of ["desktop", "mobile"]) {
      for (const theme of ["light", "dark"]) {
        expected.push(`${screen}-${layout}-${theme}-chromium-linux.png`);
      }
    }
  }
  const files = readdirSync(source).toSorted();
  if (JSON.stringify(files) !== JSON.stringify(expected.toSorted())) {
    throw new Error("Visual baseline set is incomplete or unexpected");
  }
  const target = join(root, snapshots);
  const staging = mkdtempSync(join(dirname(target), ".visual-baselines-"));
  const previous = join(staging, "previous");
  const next = join(staging, "next");
  try {
    cpSync(source, next, { recursive: true });
    if (existsSync(target)) renameSync(target, previous);
    try {
      renameSync(next, target);
    } catch (error) {
      if (existsSync(previous)) renameSync(previous, target);
      throw error;
    }
  } finally {
    if (existsSync(target) || !existsSync(previous)) {
      rmSync(staging, { recursive: true, force: true });
    }
  }
}

const directory = mkdtempSync(join(tmpdir(), "veylo-visual-"));
const output = join(root, "test-results/visual-container");
try {
  stageSource(directory);
  if (mode === "rebaseline") rmSync(join(directory, snapshots), { recursive: true, force: true });
  const buildContext = join(directory, ".docker-build");
  mkdirSync(buildContext);
  cpSync(join(directory, "tests/e2e/visual.Dockerfile"), join(buildContext, "Dockerfile"));
  run([
    "docker",
    "build",
    "--platform",
    "linux/amd64",
    "-t",
    image,
    buildContext,
  ]);
  const update = mode === undefined ? "none" : "all";
  run([
    "docker",
    "run",
    "--rm",
    "--init",
    "--ipc=host",
    "--platform",
    "linux/amd64",
    "--user",
    `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
    "-e",
    "HOME=/tmp",
    "--mount",
    `type=bind,source=${directory},target=/workspace`,
    image,
    "sh",
    "-c",
    `bun install --frozen-lockfile && bun run build && VEYLO_PWA_TEST=1 VEYLO_UI_VISUAL=1 bun run test:e2e tests/e2e/ui-visual.spec.ts --update-snapshots=${update}`,
  ]);
  if (mode !== undefined) publishBaselines(directory);
} finally {
  const results = join(directory, "test-results");
  rmSync(output, { recursive: true, force: true });
  if (existsSync(results)) {
    mkdirSync(dirname(output), { recursive: true });
    cpSync(results, output, { recursive: true });
  }
  rmSync(directory, { recursive: true, force: true });
}
