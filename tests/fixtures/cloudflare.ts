import { type D1Database } from "@cloudflare/workers-types";
import { type Env } from "../../apps/api/src/index";
export function unavailable(): never {
  throw new Error("Unexpected fixture operation");
}
export const unusedDatabase: D1Database = {
  prepare: unavailable,
  batch: unavailable,
  exec: unavailable,
  withSession: unavailable,
  // D1Database requires this deprecated method; the fixture rejects any invocation.
  dump: unavailable,
};
export function workerEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: unusedDatabase,
    FILES: { get: unavailable, put: unavailable, delete: unavailable },
    PAGES: { idFromName: unavailable, get: unavailable },
    APP_ORIGIN: "http://localhost",
    RP_ID: "localhost",
    TURNSTILE_SITE_KEY: "test-site",
    TURNSTILE_SECRET_KEY: "test-secret",
    RATE_LIMITER: { limit: unavailable },
    AUTH_LIMITER: { limit: unavailable },
    ...overrides,
  };
}
