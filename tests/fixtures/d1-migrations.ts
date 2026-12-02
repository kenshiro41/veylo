import { readdir, readFile } from "node:fs/promises";
import type { D1Database } from "@cloudflare/workers-types";

export async function applyMigrations(
  db: D1Database,
  directory = new URL("../../packages/db/migrations/", import.meta.url),
) {
  const files = (await readdir(directory)).filter((name) => name.endsWith(".sql")).toSorted();
  for (const file of files) {
    const migration = await readFile(new URL(file, directory), "utf8");
    const statements = migration
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0);
    if (statements.length > 0) await db.batch(statements.map((statement) => db.prepare(statement)));
  }
}
