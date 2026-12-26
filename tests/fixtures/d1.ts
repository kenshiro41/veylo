import { type D1Database, type D1PreparedStatement } from "@cloudflare/workers-types";
import { Miniflare } from "miniflare";
import { unavailable } from "./cloudflare";
import { applyMigrations } from "./d1-migrations";
import { requireValue } from "./required";

let current: { runtime: Miniflare; database: D1Database } | undefined;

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

export async function initD1() {
  await disposeD1();
  current = await initializeDatabase();
}

export async function disposeD1() {
  const existing = current;
  current = undefined;
  await existing?.runtime.dispose();
}

function getDatabase() {
  if (!current) throw new Error("Test D1 was not initialized");
  return current.database;
}

function prepareBound(database: D1Database, sql: string, params: unknown[]) {
  if (params.length > 100) throw new Error("D1 supports at most 100 bound parameters");
  return database.prepare(sql).bind(...params);
}

// Preserve D1's typed query contract while executing every statement on real workerd D1.
class Query implements D1PreparedStatement {
  params: unknown[] = [];
  constructor(readonly sql: string) {}
  bind(...params: unknown[]) {
    this.params = params;
    return this;
  }
  async run<T = Record<string, unknown>>() {
    const results = await getDatabase().batch<T>([
      prepareBound(getDatabase(), this.sql, this.params),
    ]);
    return requireValue(results[0]);
  }
  all<T = Record<string, unknown>>() {
    return this.run<T>();
  }
  first = unavailable;
  raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  raw(options?: { columnNames?: boolean }): Promise<unknown[]> {
    if (options?.columnNames) {
      return Promise.reject(new Error("Column headers are not used by the D1 fixture"));
    }
    return prepareBound(getDatabase(), this.sql, this.params).raw();
  }
}

interface TestD1PreparedStatement extends D1PreparedStatement {
  readonly sql: string;
  readonly params: unknown[];
}

interface TestD1Database extends D1Database {
  prepare(query: string): TestD1PreparedStatement;
}

export const d1: TestD1Database = {
  prepare: (sql: string) => new Query(sql),
  batch<T = unknown>(statements: D1PreparedStatement[]) {
    const database = getDatabase();
    return database.batch<T>(
      statements.map((statement) => {
        if (!(statement instanceof Query)) throw new Error("Expected a fixture query");
        return prepareBound(database, statement.sql, statement.params);
      }),
    );
  },
  exec: unavailable,
  withSession: unavailable,
  dump: unavailable,
};
