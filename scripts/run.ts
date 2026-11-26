import { existsSync } from "node:fs";
import { resolve } from "node:path";
const root = resolve(import.meta.dir, "..");
const path = `${root}/node_modules/.bin:${process.env.PATH}`;
const task = process.argv.at(2);
if (!task) throw new Error("Unknown task: undefined");
const command = process.argv.at(3);
const args = process.argv.slice(4);
const tasks: Partial<Record<string, { cmd: string[]; cwd?: string }>> = {
  web: { cmd: ["vp", command ?? "dev", ...args], cwd: `${root}/apps/web` },
  test: { cmd: ["vp", "test", "run", "--config", "vite.config.ts", ...process.argv.slice(3)] },
  mutator: { cmd: ["scripts/mutator/cli.ts", ...process.argv.slice(3)] },
  format: { cmd: ["vp", "fmt", ...process.argv.slice(3)] },
  lint: { cmd: ["vp", "lint", "--config", ".oxlintrc.json", ...process.argv.slice(3)] },
  e2e: { cmd: ["playwright", "test", ...process.argv.slice(3)] },
  cf: { cmd: ["wrangler", ...process.argv.slice(3)], cwd: `${root}/apps/web` },
  "db:generate": { cmd: ["drizzle-kit", "generate"] },
  "db:migrate": {
    cmd: [
      "wrangler",
      "d1",
      "migrations",
      "apply",
      "DB",
      "--local",
      "--config",
      "wrangler.dev.jsonc",
    ],
    cwd: `${root}/apps/web`,
  },
  "db:migrate:remote": {
    cmd: [
      "wrangler",
      "d1",
      "migrations",
      "apply",
      "DB",
      "--remote",
      "--config",
      "wrangler.deploy.jsonc",
    ],
    cwd: `${root}/apps/web`,
  },
  "deploy:check": { cmd: ["wrangler", "deploy", "--dry-run"], cwd: `${root}/apps/web` },
};
const selected = tasks[task];
if (!selected) throw new Error(`Unknown task: ${task}`);
if (!existsSync(`${root}/node_modules`)) throw new Error("Run bun install first.");
if (task === "deploy:check") {
  const build = Bun.spawn([process.execPath, "run", "build"], {
    cwd: root,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const status = await build.exited;
  if (status !== 0) process.exit(status);
}
const bin = selected.cmd[0].endsWith(".ts")
  ? resolve(root, selected.cmd[0])
  : resolve(root, "node_modules/.bin", selected.cmd[0]);
const child = Bun.spawn(
  [
    process.execPath,
    "--bun",
    "--preload",
    `${root}/scripts/bun-compat.ts`,
    bin,
    ...selected.cmd.slice(1),
  ],
  {
    cwd: selected.cwd ?? root,
    env: {
      ...process.env,
      PATH: path,
      BUN_OPTIONS: `${process.env.BUN_OPTIONS ?? ""} --preload=${root}/scripts/bun-compat.ts`,
    },
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  },
);
process.on("SIGINT", () => child.kill("SIGINT"));
process.on("SIGTERM", () => child.kill("SIGTERM"));
process.exit(await child.exited);
