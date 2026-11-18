import type { D1Database } from "@cloudflare/workers-types";
import { requireValue } from "../../packages/shared/src/index";
import { buildWorker, createRuntime, type Metric, origin, seed } from "./runtime";

const membersByUser = "workspace_members_by_user";
const candidateIndexes = [
  `CREATE INDEX ${membersByUser} ON workspace_members (user_id)`,
  "DROP INDEX sessions_user",
  "CREATE INDEX sessions_user_expires ON sessions (user_id, expires_at)",
];
const cleanup = "DELETE FROM sessions WHERE expires_at <= ?";

async function seedAccounts(db: D1Database, memberships: number) {
  const { bundle, tokens, clearance } = await seed(db, 1);
  const owner = bundle.id;
  const now = Date.now();
  await db.batch([
    db.prepare("INSERT INTO users (id, bundle, created_at) VALUES ('other', '{}', 0)"),
    db
      .prepare(`WITH RECURSIVE scope(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM scope WHERE n < ?)
      INSERT INTO vaults (id, user_id, kind, key_version, updated_at)
      SELECT printf('10000000-0000-4000-8000-%012d', n), ?, 'workspace', 1, 0 FROM scope`)
      .bind(memberships, owner),
    db.prepare(
      "INSERT INTO workspaces SELECT id, user_id, NULL FROM vaults WHERE kind = 'workspace'",
    ),
    db
      .prepare(`INSERT INTO workspace_members SELECT id, id,
      CASE WHEN id <= '10000000-0000-4000-8000-000000000010' THEN ? ELSE 'other' END, '{}'
      FROM workspaces`)
      .bind(owner),
    db
      .prepare(`WITH RECURSIVE scope(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM scope WHERE n < ?)
      INSERT INTO sessions (id, user_id, device_id, expires_at, reauth_at, created_at)
      SELECT 'bench-' || scope.n, CASE WHEN scope.n <= 100 THEN original.user_id ELSE 'other' END,
      original.device_id, CASE WHEN scope.n <= 100 THEN ? - 60000 ELSE ? + 600000 END, 0, 0
      FROM scope CROSS JOIN (SELECT user_id, device_id FROM sessions LIMIT 1) original`)
      .bind(memberships, now, now),
  ]);
  return {
    owner,
    now,
    headers: { Cookie: `veylo_session=${requireValue(tokens[0])}; veylo_human=${clearance}` },
  };
}

async function rowsRead(
  runtime: Awaited<ReturnType<typeof createRuntime>>,
  headers: Record<string, string>,
  metrics: Metric[],
) {
  const samples = [];
  for (const [path, expected] of [
    ["workspaces", 11],
    ["sessions", 1],
  ] as const) {
    const start = metrics.length;
    const response = await runtime.dispatchFetch(`${origin}/api/${path}`, { headers });
    if (!response.ok) throw new Error(`PERF /api/${path} returned ${response.status}`);
    const body: unknown = await response.json();
    if (!Array.isArray(body) || body.length !== expected)
      throw new Error(`Unexpected ${path} count`);
    await Bun.sleep(120);
    samples.push({ path, counters: metrics.slice(start) });
  }
  return samples;
}

async function writeCosts(db: D1Database, owner: string, now: number) {
  const workspace = "10000000-0000-4000-8000-000000000001";
  const before = await db.prepare("SELECT 1").run();
  const insert = await db
    .prepare("INSERT INTO workspace_members VALUES ('new', ?, 'other', '{}')")
    .bind(workspace)
    .run();
  const remove = await db.prepare("DELETE FROM workspace_members WHERE id = 'new'").run();
  const session = await db
    .prepare(`INSERT INTO sessions
    SELECT 'new', user_id, device_id, expires_at, reauth_at, created_at FROM sessions WHERE user_id = ? AND expires_at > ? LIMIT 1`)
    .bind(owner, now)
    .run();
  const plan = await db
    .prepare(`EXPLAIN QUERY PLAN ${cleanup}`)
    .bind(now)
    .all<{ detail: string }>();
  const deleted = await db.prepare(cleanup).bind(now).run();
  if (deleted.meta.changes !== 100) throw new Error("PERF cleanup count mismatch");
  return {
    databaseBytes: before.meta.size_after,
    insertMember: insert.meta.rows_written,
    deleteMember: remove.meta.rows_written,
    insertSession: session.meta.rows_written,
    removeExpiredSessions: { plan: plan.results.map((row) => row.detail), meta: deleted.meta },
  };
}

async function measure(worker: string, indexes: "existing" | "byUser" | "byUserAndExpiry") {
  const metrics: Metric[] = [];
  const runtime = await createRuntime(worker, true, metrics, 0);
  try {
    const db = await runtime.getD1Database("DB");
    const { owner, now, headers } = await seedAccounts(db, 10_000);
    await db.batch([
      db.prepare(`DROP INDEX IF EXISTS ${membersByUser}`),
      db.prepare("DROP INDEX IF EXISTS sessions_user_expires"),
      db.prepare("CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id)"),
    ]);
    if (indexes !== "existing") await db.batch(candidateIndexes.map((sql) => db.prepare(sql)));
    if (indexes === "byUserAndExpiry")
      await db.prepare("CREATE INDEX sessions_expires ON sessions (expires_at)").run();
    return {
      indexes,
      reads: await rowsRead(runtime, headers, metrics),
      writes: await writeCosts(db, owner, now),
    };
  } finally {
    await runtime.dispose();
  }
}

const worker = await buildWorker();
const results = [];
for (const indexes of ["existing", "byUser", "byUserAndExpiry"] as const)
  results.push(await measure(worker, indexes));
console.log(JSON.stringify(results, null, 2));
