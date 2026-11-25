import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { readDeploymentConfig } from "../apps/web/deployment-settings";
const root = resolve(import.meta.dir, "..");
const web = `${root}/apps/web`;
const path = `${web}/node_modules/.bin:${root}/node_modules/.bin:${process.env.PATH}`;
const task = process.argv.at(2);
if (!task) throw new Error("Unknown task: undefined");
const command = process.argv.at(3);
const args = process.argv.slice(4);
function migrateRemote() {
  const db = readDeploymentConfig(true).d1_databases.find((binding) => binding.binding === "DB");
  if (!db?.database_id || db.database_id.startsWith("00000000-"))
    throw new Error("Production D1 ID is required.");
  return ["cf", "d1", "migrations", "apply", db.database_id, "--dir", "../../packages/db/migrations"];
}
const tasks: Partial<Record<string, { cmd: string[]; cwd?: string; node?: boolean }>> = {
  web: {
    cmd: [command === "preview" ? "vp" : "cf", command ?? "dev", ...args],
    cwd: web,
    node: true,
  },
  test: { cmd: ["vp", "test", "run", "--config", "vite.config.ts", ...process.argv.slice(3)] },
  format: { cmd: ["vp", "fmt", ...process.argv.slice(3)] },
  lint: { cmd: ["vp", "lint", "--config", ".oxlintrc.json", ...process.argv.slice(3)] },
  e2e: { cmd: ["playwright", "test", ...process.argv.slice(3)] },
  cf: { cmd: ["cf", ...process.argv.slice(3)], cwd: web, node: true },
  "db:generate": { cmd: ["drizzle-kit", "generate"] },
  "db:migrate": {
    cmd: [
      "cf", "d1", "migrations", "apply", "00000000-0000-0000-0000-000000000001",
      "--local", "--dir", "../../packages/db/migrations",
    ],
    cwd: web,
    node: true,
  },
  "db:migrate:remote": {
    cmd: task === "db:migrate:remote" ? migrateRemote() : [],
    cwd: web,
    node: true,
  },
  "deploy:check": {
    cmd: ["cf", "deploy", "--dry-run", ...(process.env.VEYLO_DEPLOY_CONFIG ? ["--mode", "prod"] : [])],
    cwd: web,
    node: true,
  },
};
const selected = tasks[task];
if (!selected) throw new Error(`Unknown task: ${task}`);
if (!existsSync(`${root}/node_modules`)) throw new Error("Run bun install first.");
const bin = Bun.which(selected.cmd[0], { PATH: path });
if (!bin) throw new Error(`Command not installed: ${selected.cmd[0]}`);
const runtime = selected.node
  ? ["node"]
  : [process.execPath, "--bun", "--preload", `${root}/scripts/bun-compat.ts`];
const child = Bun.spawn([...runtime, bin, ...selected.cmd.slice(1)], {
  cwd: selected.cwd ?? root,
  env: {
    ...process.env,
    PATH: path,
    ...(selected.node
      ? {}
      : { BUN_OPTIONS: `${process.env.BUN_OPTIONS ?? ""} --preload=${root}/scripts/bun-compat.ts` }),
  },
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.on("SIGINT", () => child.kill("SIGINT"));
process.on("SIGTERM", () => child.kill("SIGTERM"));
process.exit(await child.exited);
