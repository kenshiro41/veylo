import { type D1Database } from "@cloudflare/workers-types";
import { pullSchema, requireValue } from "../../packages/shared/src/index";
import { encryptedItem } from "../../tests/fixtures/encrypted";
import { buildWorker, createRuntime, type Metric, origin, seed } from "./runtime";

async function seedEvents(db: D1Database, count: number, workspaces: number, mixed = false) {
  const { bundle, tokens, clearance } = await seed(db, 1);
  const personal = requireValue(bundle.vaults[0]).id;
  const shared = Array.from({ length: workspaces }, () => crypto.randomUUID());
  await db.batch(
    shared.map((id) =>
      db
        .prepare(
          "INSERT INTO vaults (id, user_id, kind, key_version, updated_at) VALUES (?, ?, 'workspace', 1, 0)",
        )
        .bind(id, bundle.id),
    ),
  );
  const events = new Map(
    [personal, ...shared].map((id) => [id, [] as { cursor: number; bytes: number }[]]),
  );
  const encoder = new TextEncoder();
  const sizes = [4, 12_000, 4, 240_000, 4, 600_000, 4, 1_000_000, 4, 4];
  const statements = [];
  for (let index = 0; index < count; index++) {
    const vaultId = index % 2 === 0 ? personal : shared[((index - 1) / 2) % workspaces];
    const item = encryptedItem({ vaultId });
    if (mixed) item.content.data = "A".repeat(sizes[Math.floor(index / 2) % sizes.length]);
    const ciphertext = JSON.stringify(item);
    requireValue(events.get(vaultId)).push({
      cursor: index + 1,
      bytes: encoder.encode(ciphertext).byteLength,
    });
    statements.push(
      db
        .prepare("INSERT INTO items VALUES (?, ?, ?, ?, 1, 1, 1, 0, 0, ?)")
        .bind(item.id, bundle.id, vaultId, item.revisionId, ciphertext),
    );
    if (statements.length === 100) await db.batch(statements.splice(0));
  }
  if (statements.length) await db.batch(statements);
  return {
    userId: bundle.id,
    headers: { Cookie: `veylo_session=${requireValue(tokens[0])}; veylo_human=${clearance}` },
    scopes: [
      { name: "personal", workspace: undefined, events: requireValue(events.get(personal)) },
      { name: "shared", workspace: shared[0], events: requireValue(events.get(shared[0])) },
    ],
  };
}

async function measureWorkspaceIndex(worker: string) {
  const runtime = await createRuntime(worker, false, [], 0);
  try {
    const db = await runtime.getD1Database("DB");
    const fixture = await seedEvents(db, 10_000, 20);
    const scope = requireValue(fixture.scopes.find((entry) => entry.name === "shared"));
    const before = await db.prepare("SELECT 1").run();
    await db.prepare("ALTER TABLE sync_events ADD COLUMN vault_id TEXT").run();
    const backfill = await db
      .prepare(`UPDATE sync_events SET vault_id = (
      SELECT vault_id FROM items WHERE items.id = sync_events.item_id
    )`)
      .run();
    const index = await db
      .prepare(`CREATE INDEX events_user_vault_cursor
      ON sync_events (user_id, vault_id, cursor)`)
      .run();
    const candidates = `SELECT cursor, length(cast(ciphertext AS blob)) AS size FROM sync_events
      WHERE user_id = ? AND vault_id = ? AND cursor >= ? ORDER BY cursor LIMIT 102`;
    const args = [fixture.userId, requireValue(scope.workspace), 0];
    const plan = await db
      .prepare(`EXPLAIN QUERY PLAN ${candidates}`)
      .bind(...args)
      .all<{ detail: string }>();
    const result = await db
      .prepare(candidates)
      .bind(...args)
      .all<{ cursor: number }>();
    if (
      result.results.map((row) => row.cursor).join() !==
      scope.events
        .slice(0, 102)
        .map((event) => event.cursor)
        .join()
    )
      throw new Error("Workspace index changed the cursor sequence");
    return {
      count: 10_000,
      workspaces: 20,
      prototype: "workspace index",
      plan: plan.results.map((row) => row.detail),
      candidateRowsRead: result.meta.rows_read,
      backfillRowsRead: backfill.meta.rows_read,
      backfillRowsWritten: backfill.meta.rows_written,
      indexRowsWritten: index.meta.rows_written,
      databaseBytes: { before: before.meta.size_after, after: index.meta.size_after },
    };
  } finally {
    await runtime.dispose();
  }
}

type Runtime = Awaited<ReturnType<typeof createRuntime>>;
type Fixture = Awaited<ReturnType<typeof seedEvents>>;
let sampleId = 0;

function expectedCursors(events: Fixture["scopes"][number]["events"], start: number) {
  const expected = [];
  let ciphertextBytes = 0;
  for (const event of events.slice(start, start + 100)) {
    ciphertextBytes += event.bytes;
    if (expected.length && ciphertextBytes > 1_000_000) break;
    expected.push(event.cursor);
  }
  return expected;
}

async function samplePage(
  runtime: Runtime,
  headers: Record<string, string>,
  scope: Fixture["scopes"][number],
  start: number,
) {
  const cursor = scope.events[start - 1]?.cursor ?? 0;
  const query = new URLSearchParams({ cursor: String(cursor) });
  if (scope.workspace) query.set("workspace", scope.workspace);
  const response = await runtime.dispatchFetch(`${origin}/api/sync?${query}`, {
    headers,
  });
  if (!response.ok) throw new Error(`Sync pull failed (${response.status})`);
  const body = await response.text();
  const page = pullSchema.parse(JSON.parse(body));
  const expected = expectedCursors(scope.events, start);
  if (page.events.map((event) => event.cursor).join() !== expected.join())
    throw new Error("Sync returned unexpected event cursors");
  if (
    page.cursor !== (expected.at(-1) ?? cursor) ||
    page.more !== start + expected.length < scope.events.length
  )
    throw new Error("Sync returned unexpected pagination");
  return { page, bytes: new TextEncoder().encode(body).byteLength };
}

async function sample(
  runtime: Runtime,
  fixture: Fixture,
  scenario: {
    scope: Fixture["scopes"][number];
    name: string;
    start: number;
  },
) {
  let position = scenario.start;
  let bytes = 0;
  let httpRequests = 0;
  let more: boolean;
  // Each trial represents a new client so serial trials don't share an IP rate-limit window.
  const headers = {
    ...fixture.headers,
    "CF-Connecting-IP": `2001:db8::${(++sampleId).toString(16)}`,
  };
  const before = performance.now();
  do {
    const result = await samplePage(runtime, headers, scenario.scope, position);
    httpRequests++;
    position += result.page.events.length;
    bytes += result.bytes;
    more = result.page.more;
  } while (scenario.name === "complete" && more);
  return { elapsed: performance.now() - before, bytes, httpRequests };
}

async function measure(
  worker: string,
  { count, workspaces, mixed = false }: { count: number; workspaces: number; mixed?: boolean },
  profile: boolean,
) {
  const metrics: Metric[] = [];
  const runtime = await createRuntime(worker, profile, metrics, 0);
  try {
    const fixture = await seedEvents(await runtime.getD1Database("DB"), count, workspaces, mixed);
    const scenarios = fixture.scopes.flatMap((scope) => [
      { scope, name: "first", start: 0 },
      { scope, name: "delta20", start: scope.events.length - 20 },
      { scope, name: "idle", start: scope.events.length },
      ...(count <= 1000 ? [{ scope, name: "complete", start: 0 }] : []),
    ]);
    const results = [];
    const samples = profile ? 1 : 40;
    for (const scenario of scenarios) {
      if (!profile) await sample(runtime, fixture, scenario);
      const trials = [];
      const offset = metrics.length;
      for (let index = 0; index < samples; index++)
        trials.push(await sample(runtime, fixture, scenario));
      if (profile) await Bun.sleep(120);
      const queries = metrics.slice(offset).filter((metric) => metric.performance === "d1");
      const times = trials.map((trial) => trial.elapsed).toSorted((a, b) => a - b);
      results.push({
        scope: scenario.scope.name,
        name: scenario.name,
        responseBytes: trials[0].bytes,
        httpRequests: trials[0].httpRequests,
        ...(profile
          ? {
              queries: queries.length,
              rowsRead: queries.reduce((sum, query) => sum + query.rowsRead, 0),
              rowsWritten: queries.reduce((sum, query) => sum + query.rowsWritten, 0),
              sqlMs: queries.reduce((sum, query) => sum + query.sqlMs, 0),
            }
          : {
              p50Ms: times.at(Math.ceil(times.length * 0.5) - 1),
              p95Ms: times.at(Math.ceil(times.length * 0.95) - 1),
            }),
      });
    }
    return {
      count,
      workspaces,
      profile,
      ...(mixed ? { mixed } : {}),
      results,
      plans: metrics.filter((metric) => metric.performance === "plan"),
    };
  } finally {
    await runtime.dispose();
  }
}

const worker = await buildWorker();
const results = [];
for (const scenario of [
  { count: 1000, workspaces: 1 },
  { count: 10_000, workspaces: 20 },
  { count: 100, workspaces: 1, mixed: true },
]) {
  results.push(await measure(worker, scenario, false));
  results.push(await measure(worker, scenario, true));
}
console.log(JSON.stringify([...results, await measureWorkspaceIndex(worker)], null, 2));
