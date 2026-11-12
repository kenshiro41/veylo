import { existsSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const path = `${root}/node_modules/.bin:${process.env.PATH}`;
const [task, command, ...args] = process.argv.slice(2);
const tasks: Record<string, { cmd: string[]; cwd?: string }> = {
  web: { cmd: ["vp", command ?? "dev", ...args], cwd: `${root}/apps/web` },
  typecheck: { cmd: ["tsc", "--noEmit"] },
  test: { cmd: ["vp", "test", "run", "--config", "vite.config.ts", ...process.argv.slice(3)] },
  lint: { cmd: ["vp", "lint", ...process.argv.slice(3)] },
  e2e: { cmd: ["playwright", "test", ...process.argv.slice(3)] },
  cf: { cmd: ["wrangler", ...process.argv.slice(3)], cwd: `${root}/apps/web` },
  "db:generate": { cmd: ["drizzle-kit", "generate"] },
  "db:migrate": {
    cmd: ["wrangler", "d1", "migrations", "apply", "veylo-db", "--local"],
    cwd: `${root}/apps/web`,
  },
  "db:migrate:remote": {
    cmd: ["wrangler", "d1", "migrations", "apply", "veylo-db", "--remote"],
    cwd: `${root}/apps/web`,
  },
  "deploy:check": { cmd: ["wrangler", "deploy", "--dry-run"], cwd: `${root}/apps/web` },
  deploy: { cmd: ["wrangler", "deploy"], cwd: `${root}/apps/web` },
};
const selected = tasks[task];
if (!selected) throw new Error(`Unknown task: ${task}`);
if (task === "deploy") {
  const config = Bun.JSONC.parse(await Bun.file(`${root}/apps/web/wrangler.jsonc`).text()) as {
    vars: { APP_ORIGIN: string; RP_ID: string };
    d1_databases: { database_id: string }[];
  };
  const origin = new URL(config.vars.APP_ORIGIN);
  if (
    origin.protocol !== "https:" ||
    origin.origin !== config.vars.APP_ORIGIN ||
    ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname) ||
    /(^|\.)example\.com$/.test(origin.hostname) ||
    origin.hostname !== config.vars.RP_ID ||
    config.d1_databases.some((db: { database_id: string }) =>
      db.database_id.startsWith("00000000-"),
    )
  )
    throw new Error(
      "公開前に wrangler.jsonc の APP_ORIGIN / RP_ID / D1 ID を本番環境に設定してください。",
    );
}
if (!existsSync(`${root}/node_modules`)) throw new Error("Run bun install first.");
if (task === "deploy" || task === "deploy:check") {
  const build = Bun.spawn([process.execPath, "run", "build"], {
    cwd: root,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const status = await build.exited;
  if (status !== 0) process.exit(status);
}
const bin = resolve(root, "node_modules/.bin", selected.cmd[0]);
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
