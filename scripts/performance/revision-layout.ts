import type { D1Database } from "@cloudflare/workers-types";
import { buildWorker, createRuntime } from "./runtime";

async function createTable(db: D1Database, scoped: boolean) {
  await db.batch([
    db.prepare(`CREATE TABLE revisions (
      cursor INTEGER NOT NULL${scoped ? "" : " PRIMARY KEY"},
      owner TEXT NOT NULL,
      scope TEXT NOT NULL,
      mutation TEXT NOT NULL,
      item TEXT NOT NULL,
      version INTEGER NOT NULL,
      ciphertext TEXT NOT NULL,
      navigation_changed INTEGER NOT NULL
      ${scoped ? ", PRIMARY KEY (owner, scope, cursor)" : ""}
    )${scoped ? " WITHOUT ROWID" : ""}`),
    db.prepare("CREATE UNIQUE INDEX revision_mutation ON revisions(mutation)"),
    db.prepare("CREATE UNIQUE INDEX revision_page ON revisions(item, version)"),
    db.prepare(
      "CREATE INDEX revision_navigation ON revisions(owner, scope, cursor) WHERE navigation_changed = 1",
    ),
  ]);
  if (!scoped)
    await db.prepare("CREATE INDEX revision_scope ON revisions(owner, scope, cursor)").run();
}

async function seedHistory(db: D1Database, scoped: boolean) {
  const ciphertext = Buffer.alloc(2048, 65).toString();
  await db
    .prepare(`WITH RECURSIVE numbers(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM numbers WHERE n < 11000)
      INSERT INTO revisions
      SELECT ${scoped ? "CASE WHEN n > 10000 THEN 500 + n - 10000 ELSE (n - 1) % 500 + 1 END" : "n"},
        'owner', printf('scope-%02d', CASE WHEN n > 10000 THEN 0 ELSE (n - 1) / 500 END),
        printf('mutation-%06d', n), printf('page-%05d', CASE WHEN n > 10000 THEN 1 ELSE n END),
        CASE WHEN n > 10000 THEN n - 9999 ELSE 1 END,
        ?, CASE WHEN n > 10000 THEN 0 ELSE 1 END
      FROM numbers`)
    .bind(ciphertext)
    .run();
  return ciphertext;
}

async function inspect(db: D1Database, query: string, cursor: number) {
  const { results, meta } = await db.prepare(query).bind(cursor).all();
  const plan = await db
    .prepare(`EXPLAIN QUERY PLAN ${query}`)
    .bind(cursor)
    .all<{ detail: string }>();
  return {
    rows: results.length,
    read: meta.rows_read,
    plan: plan.results.map((row) => row.detail),
  };
}

async function saveBurst(db: D1Database, scoped: boolean, ciphertext: string, navigation: boolean) {
  const nextCursor = scoped
    ? "1 + (SELECT max(cursor) FROM revisions WHERE owner = 'owner' AND scope = 'scope-00')"
    : "NULL";
  // INTEGER PRIMARY KEY accepts NULL for automatic global allocation.
  const sql = `INSERT INTO revisions
    SELECT ${nextCursor}, 'owner', 'scope-00', ?, 'page-00001', ?, ?, ?
    WHERE (? - 1) = (SELECT version FROM revisions WHERE item = 'page-00001' ORDER BY version DESC LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM revisions WHERE mutation = ?)`;
  const readWrite = [];
  const initialVersion = navigation ? 1101 : 1001;
  const start = performance.now();
  for (let index = 1; index <= 100; index++) {
    const version = initialVersion + index;
    const id = `update-${version}`;
    const { meta } = await db
      .prepare(sql)
      .bind(id, version, ciphertext, +navigation, version, id)
      .run();
    if (meta.changes !== 1) throw new Error("Revision layout benchmark lost an independent save");
    readWrite.push(meta);
  }
  return {
    ms: performance.now() - start,
    read: readWrite.reduce((total, meta) => total + meta.rows_read, 0),
    written: readWrite.reduce((total, meta) => total + meta.rows_written, 0),
    databaseBytes: readWrite.at(-1)?.size_after,
  };
}

async function compare(worker: string, scoped: boolean) {
  const runtime = await createRuntime(worker, false, [], 0);
  try {
    const db = await runtime.getD1Database("DB");
    await createTable(db, scoped);
    const ciphertext = await seedHistory(db, scoped);
    const body = await saveBurst(db, scoped, ciphertext, false);
    const navigation = await saveBurst(db, scoped, ciphertext, true);
    const scope = "owner = 'owner' AND scope = 'scope-00'";
    const page = "item = 'page-00001'";
    const full = `SELECT cursor, ciphertext FROM revisions WHERE ${scope} AND cursor > ? ORDER BY cursor LIMIT 101`;
    return {
      layout: scoped ? "scoped-primary-key" : "global-rowid",
      body,
      navigation,
      initial: await inspect(db, full, 0),
      delta: await inspect(db, full, scoped ? 1500 : 11000),
      page: await inspect(
        db,
        `SELECT version, ciphertext FROM revisions WHERE ${page}
        AND version > ? ORDER BY version LIMIT 101`,
        1101,
      ),
      list: await inspect(
        db,
        `SELECT cursor, ciphertext FROM revisions WHERE ${scope}
        AND navigation_changed = 1 AND cursor > ? ORDER BY cursor LIMIT 101`,
        0,
      ),
    };
  } finally {
    await runtime.dispose();
  }
}

const worker = await buildWorker();
console.log(JSON.stringify([await compare(worker, false), await compare(worker, true)], null, 2));
