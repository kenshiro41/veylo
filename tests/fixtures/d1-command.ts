import { type D1Database } from "@cloudflare/workers-types";
import { type BrowserCommandContext } from "vite-plus/test/node";
import { Miniflare } from "miniflare";
import { applyMigrations } from "./d1-migrations";
export interface Statement {
  sql: string;
  params: unknown[];
}
const databases = new Map<string, { runtime: Miniflare; database: D1Database }>();
async function initializeDatabase() {
  const runtime = new Miniflare({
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
  try {
    const database = await runtime.getD1Database("DB");
    await applyMigrations(database);
    return { runtime, database };
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}
export async function d1Command(
  context: Pick<BrowserCommandContext, "sessionId" | "testPath">,
  action: "init" | "dispose" | "batch" | "raw",
  statements: Statement[] = [],
) {
  const key = `${context.sessionId}:${context.testPath}`;
  const existing = databases.get(key);
  if (action === "dispose" || action === "init") {
    databases.delete(key);
    await existing?.runtime.dispose();
    if (action === "init") databases.set(key, await initializeDatabase());
    return;
  }
  if (!existing) throw new Error("Test D1 was not initialized");
  const queries = statements.map(({ sql, params }) => {
    if (params.length > 100) throw new Error("D1 supports at most 100 bound parameters");
    return existing.database.prepare(sql).bind(...params);
  });
  if (action === "batch") return existing.database.batch(queries);
  const query = queries.at(0);
  if (!query) throw new Error("Expected a raw query");
  return query.raw();
}
