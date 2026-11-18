import type { D1Database } from "@cloudflare/workers-types";
import { readdir, readFile } from "node:fs/promises";

export async function applyMigrations(db: D1Database) {
  const directory = new URL("../../packages/db/migrations/", import.meta.url);
  const files = (await readdir(directory)).filter((name) => name.endsWith(".sql")).toSorted();
  for (const file of files) {
    const migration = await readFile(new URL(file, directory), "utf8");
    for (const statement of migration.split("--> statement-breakpoint"))
      if (statement.trim()) await db.prepare(statement).run();
  }
}
