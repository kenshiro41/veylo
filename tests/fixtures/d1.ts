import { type D1PreparedStatement, type D1Result } from "@cloudflare/workers-types";
import { commands } from "vite-plus/test/browser";
import { unavailable } from "./cloudflare";
import { type Statement } from "./d1-command";
import { requireValue } from "./required";
declare module "vitest/internal/browser" {
  interface BrowserCommands {
    d1: {
      (action: "init" | "dispose"): Promise<void>;
      <T = unknown>(action: "batch", statements: Statement[]): Promise<D1Result<T>[]>;
      <T = unknown[]>(action: "raw", statements: Statement[]): Promise<T[]>;
    };
  }
} // Preserve D1's typed query contract while executing every statement on real workerd D1.
class Query implements D1PreparedStatement {
  params: unknown[] = [];
  constructor(readonly sql: string) {}
  bind(...params: unknown[]) {
    this.params = params;
    return this;
  }
  async run<T = Record<string, unknown>>() {
    return requireValue(
      (await commands.d1<T>("batch", [{ sql: this.sql, params: this.params }]))[0],
    );
  }
  all<T = Record<string, unknown>>() {
    return this.run<T>();
  }
  first = unavailable;
  raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  raw(options?: { columnNames?: boolean }): Promise<unknown[]> {
    if (options?.columnNames)
      return Promise.reject(new Error("Column headers are not used by the D1 fixture"));
    return commands.d1("raw", [{ sql: this.sql, params: this.params }]);
  }
}
export const d1 = {
  prepare: (sql: string) => new Query(sql),
  batch<T = unknown>(statements: D1PreparedStatement[]) {
    return commands.d1<T>(
      "batch",
      statements.map((statement) => {
        if (!(statement instanceof Query)) throw new Error("Expected a fixture query");
        return { sql: statement.sql, params: statement.params };
      }),
    );
  },
  exec: unavailable,
  withSession: unavailable,
  dump: unavailable,
};
