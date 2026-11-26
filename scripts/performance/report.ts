import type { Metric } from "./runtime";
import type { Sample } from "./browser";

export type HttpSample = {
  ms: number;
  status: number;
  route: string;
  events?: number;
  bytes?: number;
};
export type Result = {
  operation: string;
  ms: number;
  client: Sample[];
  http: HttpSample[];
  worker: Metric[];
  yjsBytes?: number;
};

function quantiles(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (q: number) => sorted[Math.ceil(sorted.length * q) - 1];
  return { count: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

function measurements(values: number[]) {
  return { ...quantiles(values), total: values.reduce((total, value) => total + value, 0) };
}

type Plan = Extract<Metric, { performance: "plan" }>;

function summarizeWorker(metrics: Metric[], plans: Plan[]) {
  const sql = metrics.filter((metric) => metric.performance === "d1");
  const queries = [...new Set(sql.map((metric) => metric.query))];
  const invocations = metrics.filter((metric) => metric.performance === "invocation");
  const counters: Partial<Record<Metric["performance"], number>> = Object.fromEntries(
    [...new Set(metrics.map((metric) => metric.performance))].map((name) => [
      name,
      metrics.filter((metric) => metric.performance === name).length,
    ]),
  );
  const batches = metrics.filter((metric) => metric.performance === "d1Batch");
  const d1Calls =
    sql.length + batches.length - batches.reduce((total, batch) => total + batch.statements, 0);
  return {
    counters,
    bindingCalls: {
      d1: d1Calls,
      durableObjects: counters.doFetch ?? 0,
      rateLimit: counters.rateLimit ?? 0,
      r2Reads: counters.r2Read ?? 0,
      r2Writes: counters.r2Write ?? 0,
      r2Deletes: counters.r2Delete ?? 0,
    },
    d1Statements: sql.length,
    d1RowsRead: sql.reduce((sum, metric) => sum + metric.rowsRead, 0),
    d1RowsWritten: sql.reduce((sum, metric) => sum + metric.rowsWritten, 0),
    wsPayloadBytes: measurements(
      metrics.flatMap((metric) => ("bytes" in metric ? (metric.bytes ?? []) : [])),
    ),
    d1ByQuery: Object.fromEntries(
      queries.map((query) => {
        const rows = sql.filter((metric) => metric.query === query);
        return [
          query,
          {
            bindingMs: measurements(rows.flatMap((row) => (row.ms === null ? [] : [row.ms]))),
            sqlMs: measurements(rows.map((row) => row.sqlMs)),
            rowsRead: measurements(rows.map((row) => row.rowsRead)),
            rowsWritten: measurements(rows.map((row) => row.rowsWritten)),
            plan: plans.find((row) => row.query === query)?.steps,
          },
        ];
      }),
    ),
    workers: invocationSummary(invocations.filter((metric) => !metric.durableObject)),
    durableObjects: invocationSummary(invocations.filter((metric) => metric.durableObject)),
  };
}

function invocationSummary(invocations: Extract<Metric, { performance: "invocation" }>[]) {
  const cpu = invocations.map((metric) => metric.cpuMs);
  const wall = invocations.map((metric) => metric.wallMs);
  return {
    count: invocations.length,
    failed: invocations.filter((metric) => metric.failed).length,
    // Local workerd can omit these measurements and report all zeroes.
    cpuMs: cpu.some((value) => value > 0) ? measurements(cpu) : null,
    wallMs: wall.some((value) => value > 0) ? measurements(wall) : null,
  };
}

function summarizeOperation(samples: Result[], plans: Plan[], details: boolean) {
  const http = samples.flatMap((sample) => sample.http);
  const client = samples.flatMap((sample) => sample.client);
  const failures = http.filter((sample) => sample.status === 0 || sample.status >= 400);
  return {
    latencyMs: quantiles(samples.map((sample) => sample.ms)),
    httpLatencyMs: quantiles(http.map((sample) => sample.ms).filter((ms) => ms >= 0)),
    httpRequests: http.length,
    httpByRoute: Object.fromEntries(
      [...new Set(http.map((sample) => sample.route))].map((route) => [
        route,
        http.filter((sample) => sample.route === route).length,
      ]),
    ),
    httpFailures: failures.length,
    httpErrorRate: http.length ? failures.length / http.length : null,
    eventsPerPage: http.flatMap((sample) => sample.events ?? []),
    yjsSnapshotBytes: measurements(samples.flatMap((sample) => sample.yjsBytes ?? [])),
    ...(details
      ? {
          client: Object.fromEntries(
            [...new Set(client.map((sample) => sample.metric))].map((metric) => {
              const entries = client.filter((sample) => sample.metric === metric);
              return [metric, measurements(entries.map((sample) => sample.ms))];
            }),
          ),
          javascriptBytes: measurements(client.flatMap((sample) => sample.bytes ?? [])),
          httpPayloadBytes: measurements(http.flatMap((sample) => sample.bytes ?? [])),
          runtime: summarizeWorker(
            samples.flatMap((sample) => sample.worker),
            plans,
          ),
        }
      : {}),
  };
}

export function summary(runs: Result[][], details: boolean) {
  const results = runs.flat();
  const operations = [...new Set(results.map((result) => result.operation))];
  const plans = results.flatMap((result) =>
    result.worker.filter((row) => row.performance === "plan"),
  );
  return Object.fromEntries(
    operations.map((operation) => [
      operation,
      summarizeOperation(
        results.filter((result) => result.operation === operation),
        plans,
        details,
      ),
    ]),
  );
}

export type FailureSummary = {
  sample: number;
  operation?: string;
  message: string;
};

export function firstErrorLine(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.split(/\r?\n/u, 1)[0]?.trim() || "Unknown error";
}

export function buildReport<TConfig, TEnvironment>({
  config,
  environment,
  runs,
  details,
  failure,
}: {
  config: TConfig;
  environment: TEnvironment;
  runs: Result[][];
  details: boolean;
  failure?: FailureSummary;
}) {
  const base = {
    config,
    environment,
    summary: summary(runs, details),
  };
  if (!failure) return base;
  return {
    ...base,
    completedSamples: Math.max(0, failure.sample - 1),
    failure,
  };
}
