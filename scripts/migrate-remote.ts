import { resolve } from "node:path";
import { migrationsDirectory, readDeploymentConfig } from "../apps/web/deployment-settings.ts";

const root = resolve(import.meta.dir, "..");
const config = readDeploymentConfig(true);
const db = config.databases.find((binding) => binding.binding === "DB");
if (!db?.id) throw new Error("Missing resolved production D1 database ID.");

const child = Bun.spawn(
  [
    process.execPath,
    "run",
    "cf",
    "d1",
    "migrations",
    "apply",
    db.id,
    "--dir",
    migrationsDirectory,
  ],
  {
    cwd: root,
    env: process.env,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  },
);
const status = await child.exited;
if (status !== 0) process.exit(status);
