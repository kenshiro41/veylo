import type {
  D1Database,
  D1Meta,
  D1PreparedStatement,
  D1Result,
  TraceItem,
} from "@cloudflare/workers-types";
import { app, PageRoom as ApiPageRoom, type Env } from "../../apps/api/src/index";

const row = (metric: string, values: object = {}) =>
  console.log(JSON.stringify({ performance: metric, ...values }));

type RoomSocket = Parameters<ApiPageRoom["webSocketMessage"]>[0];

const plans = new Set<string>();

function queryId(sql: string) {
  let hash = 2166136261;
  for (let index = 0; index < sql.length; index++)
    hash = Math.imul(hash ^ sql.charCodeAt(index), 16777619);
  return (hash >>> 0).toString(16);
}

class Statement implements D1PreparedStatement {
  constructor(
    private db: D1Database,
    readonly sql: string,
    readonly params: unknown[] = [],
  ) {}
  bind(...params: unknown[]) {
    return new Statement(this.db, this.sql, params);
  }
  native() {
    return this.db.prepare(this.sql).bind(...this.params);
  }
  record(meta: D1Meta, ms: number | null) {
    row("d1", {
      query: queryId(this.sql),
      ms,
      sqlMs: meta.timings?.sql_duration_ms ?? meta.duration,
      rowsRead: meta.rows_read,
      rowsWritten: meta.rows_written,
    });
  }
  async plan() {
    if (plans.has(this.sql)) return;
    plans.add(this.sql);
    const plan = await this.db
      .prepare(`EXPLAIN QUERY PLAN ${this.sql}`)
      .bind(...this.params)
      .all<{ detail: string }>();
    row("plan", {
      query: queryId(this.sql),
      steps: plan.results.map(({ detail }) => {
        const index = /\b(?:INDEX|PRIMARY KEY)(?: ([\w]+))?/u.exec(detail);
        return { method: detail.split(" ", 1)[0], index: index?.[1] ?? index?.[0] };
      }),
    });
  }
  private async measureResult<T>(query: (statement: D1PreparedStatement) => Promise<D1Result<T>>) {
    const start = performance.now();
    const result = await query(this.native());
    this.record(result.meta, performance.now() - start);
    return result;
  }
  run<T>() {
    return this.measureResult((statement) => statement.run<T>());
  }
  all<T>() {
    return this.measureResult((statement) => statement.all<T>());
  }
  async first<T>(column?: string) {
    const start = performance.now();
    const result =
      column === undefined ? await this.native().first<T>() : await this.native().first<T>(column);
    await this.profileRead(performance.now() - start);
    return result;
  }
  raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw(options?: { columnNames?: boolean }): Promise<unknown> {
    if (
      !options?.columnNames &&
      /^\s*insert\b/iu.test(this.sql) &&
      /\breturning\b/iu.test(this.sql)
    ) {
      // Drizzle consumes positional rows. Execute the write once, retaining its D1 metadata.
      const { results } = await this.all<Record<string, unknown>>();
      await this.plan();
      return results.map((record) => Object.values(record));
    }
    const start = performance.now();
    const result = options?.columnNames
      ? await this.native().raw({ columnNames: true })
      : await this.native().raw();
    await this.profileRead(performance.now() - start);
    return result;
  }
  private async profileRead(ms: number) {
    // D1 raw()/first() drop metadata. Replay only reads in the separate instrumented run.
    if (!/^\s*(?:select|with)\b/iu.test(this.sql))
      throw new Error("PERF expected a read-only SELECT");
    // A WITH clause can precede a write. The SELECT wrapper restricts the replay to reads.
    const statement = /^\s*with\b/iu.test(this.sql)
      ? this.db.prepare(`select * from (${this.sql})`).bind(...this.params)
      : this.native();
    const result = await statement.all();
    this.record(result.meta, ms);
    await this.plan();
  }
}

function observeD1(db: D1Database): D1Database {
  return {
    prepare: (sql) => new Statement(db, sql),
    exec: db.exec.bind(db),
    withSession: db.withSession.bind(db),
    dump: db.dump.bind(db),
    async batch<T>(statements: D1PreparedStatement[]) {
      const queries = statements.map((statement) => {
        if (!(statement instanceof Statement))
          throw new Error("PERF expected a prepared statement");
        return statement;
      });
      const start = performance.now();
      const results = await db.batch<T>(queries.map((statement) => statement.native()));
      const ms = performance.now() - start;
      row("d1Batch", { ms, statements: results.length });
      results.forEach((result, index) => queries[index].record(result.meta, null));
      await Promise.all(queries.map((query) => query.plan()));
      return results;
    },
  };
}

type BenchmarkEnv = Env & { PERF_DETAILS: boolean };

function observeLimiter(binding: Env["RATE_LIMITER"]) {
  return (
    binding && {
      limit(options: { key: string }) {
        row("rateLimit");
        return binding.limit(options);
      },
    }
  );
}

function observe(env: BenchmarkEnv): Env {
  if (!env.PERF_DETAILS) return env;
  return {
    ...env,
    DB: observeD1(env.DB),
    RATE_LIMITER: observeLimiter(env.RATE_LIMITER),
    AUTH_LIMITER: observeLimiter(env.AUTH_LIMITER),
    PAGES: {
      idFromName: (name) => env.PAGES.idFromName(name),
      get(id) {
        const room = env.PAGES.get(id);
        return {
          fetch(request) {
            row("doFetch");
            return room.fetch(request);
          },
        };
      },
    },
    FILES: {
      get: (key) => {
        row("r2Read");
        return env.FILES.get(key);
      },
      put: (key, value, options) => {
        row("r2Write");
        return env.FILES.put(key, value, options);
      },
      delete: (key) => {
        row("r2Delete");
        return env.FILES.delete(key);
      },
    },
  };
}

const observedSockets = new WeakMap<RoomSocket, RoomSocket>();
const encoder = new TextEncoder();

function observeSocket(socket: RoomSocket): RoomSocket {
  const observed = observedSockets.get(socket);
  if (observed) return observed;
  const wrapper = {
    send(message: string) {
      row(/^\{"type":"(?:event|sync|update)"/u.test(message) ? "wsDelivery" : "wsSent", {
        bytes: encoder.encode(message).byteLength,
      });
      socket.send(message);
    },
    close: socket.close.bind(socket),
    deserializeAttachment: socket.deserializeAttachment.bind(socket),
    serializeAttachment: socket.serializeAttachment.bind(socket),
  };
  observedSockets.set(socket, wrapper);
  return wrapper;
}

export class PageRoom extends ApiPageRoom {
  constructor(context: ConstructorParameters<typeof ApiPageRoom>[0], env: BenchmarkEnv) {
    super(
      env.PERF_DETAILS
        ? {
            id: context.id,
            acceptWebSocket(socket) {
              row("wsConnection");
              context.acceptWebSocket(socket);
            },
            getWebSockets: () => context.getWebSockets().map(observeSocket),
          }
        : context,
      observe(env),
    );
    this.details = env.PERF_DETAILS;
  }
  private details: boolean;
  override webSocketMessage(socket: RoomSocket, message: string | ArrayBuffer) {
    if (!this.details) return super.webSocketMessage(socket, message);
    row("wsReceived", {
      bytes: typeof message === "string" ? encoder.encode(message).byteLength : message.byteLength,
    });
    return super.webSocketMessage(observeSocket(socket), message);
  }
  override webSocketClose(socket: RoomSocket, code: number, reason: string) {
    if (this.details) row("wsClosed");
    super.webSocketClose(socket, code, reason);
  }
}

export default {
  fetch(request: Request, env: BenchmarkEnv, context: Parameters<typeof app.fetch>[2]) {
    return app.fetch(request, observe(env), context);
  },
};

export function tail(events: TraceItem[]) {
  for (const event of events)
    row("invocation", {
      durableObject: event.executionModel === "durableObject" || Boolean(event.durableObjectId),
      cpuMs: event.cpuTime,
      wallMs: event.wallTime,
      failed: event.outcome !== "ok",
    });
}
