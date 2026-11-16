import type {
  D1Database as WorkerD1Database,
  D1Result as WorkerD1Result,
} from "@cloudflare/workers-types";

// Drizzle's D1 declarations refer to these globals; other Worker types stay scoped to imports.
declare global {
  type D1Database = WorkerD1Database;
  type D1Result<T = unknown> = WorkerD1Result<T>;
}
