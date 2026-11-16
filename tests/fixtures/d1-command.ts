import type { D1Database } from "@cloudflare/workers-types";
import { Miniflare } from "miniflare";
import { readFile } from "node:fs/promises";

export interface Statement {
  sql: string;
  params: unknown[];
}
let runtime: Miniflare | undefined;
let database: D1Database | undefined;

export async function d1Command(
  _context: unknown,
  action: "init" | "dispose" | "batch" | "raw",
  statements: Statement[] = [],
) {
  if (action === "dispose") {
    await runtime?.dispose();
    runtime = undefined;
    database = undefined;
    return;
  }
  if (action === "init") {
    runtime = new Miniflare({
      workers: [
        {
          config: {
            name: "test",
            compatibilityDate: "2026-11-03",
            manifest: {
              mainModule: "worker.js",
              modules: {
                "worker.js": {
                  type: "esm",
                  contents: "export default { fetch() { return new Response(null); } }",
                },
              },
            },
            env: { DB: { type: "d1", id: "test" } },
          },
        },
      ],
    });
    database = (await runtime.getD1Database("DB")) as unknown as D1Database;
    for (const name of ["0000_young_marrow.sql", "0001_atomic_events.sql", "0002_workspaces.sql"]) {
      const migration = await readFile(
        new URL(`../../packages/db/migrations/${name}`, import.meta.url),
        "utf8",
      );
      for (const sql of migration.split("--> statement-breakpoint").filter((sql) => sql.trim()))
        await database.prepare(sql).run();
    }
    return;
  }
  if (!database) throw new Error("Test D1 was not initialized");
  const queries = statements.map(({ sql, params }) => {
    if (params.length > 100) throw new Error("D1 supports at most 100 bound parameters");
    return database!.prepare(sql).bind(...params);
  });
  return action === "raw" ? queries[0].raw() : database.batch(queries);
}
