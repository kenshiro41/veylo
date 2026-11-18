import { type D1Database } from "@cloudflare/workers-types";
import { pullSchema, requireValue } from "../../packages/shared/src/index";
import { encryptedItem } from "../../tests/fixtures/encrypted";
import { buildWorker, createRuntime, type Metric, origin, seed } from "./runtime";

async function seedEvents(db: D1Database, count: number, workspaces: number) {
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
  const cursors = new Map([personal, ...shared].map((id) => [id, [] as number[]]));
  const statements = [];
  for (let index = 0; index < count; index++) {
    const vaultId = index % 2 === 0 ? personal : shared[((index - 1) / 2) % workspaces];
    const item = encryptedItem({ vaultId });
    requireValue(cursors.get(vaultId)).push(index + 1);
    statements.push(
      db
        .prepare("INSERT INTO items VALUES (?, ?, ?, ?, 1, 1, 1, 0, 0, ?)")
        .bind(item.id, bundle.id, vaultId, item.revisionId, JSON.stringify(item)),
    );
    if (statements.length === 100) await db.batch(statements.splice(0));
  }
  if (statements.length) await db.batch(statements);
  return {
    headers: { Cookie: `veylo_session=${requireValue(tokens[0])}; veylo_human=${clearance}` },
    scopes: [
      { name: "personal", workspace: undefined, cursors: requireValue(cursors.get(personal)) },
      { name: "shared", workspace: shared[0], cursors: requireValue(cursors.get(shared[0])) },
    ],
  };
}

type Runtime = Awaited<ReturnType<typeof createRuntime>>;
type Fixture = Awaited<ReturnType<typeof seedEvents>>;

async function sample(
  runtime: Runtime,
  fixture: Fixture,
  scope: Fixture["scopes"][number],
  start: number,
) {
  const cursor = scope.cursors[start - 1] ?? 0;
  const query = new URLSearchParams({ cursor: String(cursor) });
  if (scope.workspace) query.set("workspace", scope.workspace);
  const before = performance.now();
  const response = await runtime.dispatchFetch(`${origin}/api/sync?${query}`, {
    headers: fixture.headers,
  });
  if (!response.ok) throw new Error(`Sync pull failed (${response.status})`);
  const page = pullSchema.parse(await response.json());
  const elapsed = performance.now() - before;
  const expected = scope.cursors.slice(start, start + 100);
  if (page.events.map((event) => event.cursor).join() !== expected.join())
    throw new Error("Sync returned unexpected event cursors");
  if (
    page.cursor !== (expected.at(-1) ?? cursor) ||
    page.more !== start + 100 < scope.cursors.length
  )
    throw new Error("Sync returned unexpected pagination");
  return elapsed;
}

async function measure(worker: string, count: number, workspaces: number, profile: boolean) {
  const metrics: Metric[] = [];
  const runtime = await createRuntime(worker, profile, metrics);
  try {
    const fixture = await seedEvents(await runtime.getD1Database("DB"), count, workspaces);
    const scenarios = fixture.scopes.flatMap((scope) => [
      { scope, name: "first", start: 0 },
      { scope, name: "delta20", start: scope.cursors.length - 20 },
      { scope, name: "idle", start: scope.cursors.length },
    ]);
    const results = [];
    const samples = profile ? 1 : 40;
    for (const { scope, name, start } of scenarios) {
      if (!profile) await sample(runtime, fixture, scope, start);
      const times = [];
      const offset = metrics.length;
      for (let index = 0; index < samples; index++)
        times.push(await sample(runtime, fixture, scope, start));
      if (profile) await Bun.sleep(120);
      const queries = metrics.slice(offset).filter((metric) => metric.performance === "d1");
      results.push({
        scope: scope.name,
        name,
        ...(profile
          ? {
              queries: queries.length,
              rowsRead: queries.reduce((sum, query) => sum + query.rowsRead, 0),
            }
          : { p95Ms: times.toSorted((a, b) => a - b).at(Math.ceil(times.length * 0.95) - 1) }),
      });
    }
    return {
      count,
      workspaces,
      profile,
      results,
      plans: metrics.filter((metric) => metric.performance === "plan"),
    };
  } finally {
    await runtime.dispose();
  }
}

const worker = await buildWorker();
const results = [];
for (const [count, workspaces] of [
  [1000, 1],
  [10000, 20],
]) {
  results.push(await measure(worker, count, workspaces, false));
  results.push(await measure(worker, count, workspaces, true));
}
console.log(JSON.stringify(results, null, 2));
