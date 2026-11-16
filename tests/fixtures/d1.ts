import type { D1Database, D1Result } from "@cloudflare/workers-types";
import { commands } from "vitest/browser";
import type { Statement } from "./d1-command";

declare module "vitest/internal/browser" {
  interface BrowserCommands {
    d1: {
      (action: "init" | "dispose"): Promise<void>;
      (action: "batch", statements: Statement[]): Promise<D1Result[]>;
      (action: "raw", statements: Statement[]): Promise<unknown[][]>;
    };
  }
}

// Forward the D1 binding over Vitest's server commands; SQL runs on real workerd D1.
export const d1 = {
  prepare(sql: string) {
    return {
      sql,
      params: [] as unknown[],
      bind(...params: unknown[]) {
        this.params = params;
        return this;
      },
      async run() {
        return (await commands.d1("batch", [{ sql, params: this.params }]))[0];
      },
      async all() {
        return this.run();
      },
      async raw() {
        return commands.d1("raw", [{ sql, params: this.params }]);
      },
    };
  },
  batch(statements: Statement[]) {
    return commands.d1(
      "batch",
      statements.map(({ sql, params }) => ({ sql, params })),
    );
  },
} as unknown as D1Database;
