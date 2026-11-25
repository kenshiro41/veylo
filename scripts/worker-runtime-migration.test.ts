import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { encryptedItem } from "../tests/fixtures/encrypted";

const directory = new URL("../packages/db/migrations/", import.meta.url);
const migration = "0008_medical_human_torch.sql";

async function priorSchema(db: Database) {
  db.exec("PRAGMA foreign_keys = ON");
  const files = (await readdir(directory)).filter((file) => file.endsWith(".sql")).toSorted();
  for (const file of files.slice(0, files.indexOf(migration))) {
    db.exec(await Bun.file(new URL(file, directory)).text());
  }
  db.exec(`INSERT INTO users (id, bundle, created_at) VALUES ('owner', '{}', 0);
    INSERT INTO vaults (id, user_id, kind, key_version, updated_at) VALUES
      ('private', 'owner', 'notes', 1, 0), ('workspace', 'owner', 'workspace', 1, 0);`);
}

function seedLegacyPage(db: Database, vaultId: string, edits: number) {
  const pageId = crypto.randomUUID();
  const save = db.query(`INSERT INTO items
    (id, user_id, vault_id, revision_id, crypto_version, key_version, version, updated_at, deleted, ciphertext)
    VALUES (?, 'owner', ?, ?, 1, 1, ?, 0, 0, ?)
    ON CONFLICT(id) DO UPDATE SET revision_id = excluded.revision_id, version = excluded.version,
      ciphertext = excluded.ciphertext`);
  for (let version = 1; version <= edits; version++) {
    const item = encryptedItem({ id: pageId, vaultId });
    save.run(pageId, vaultId, item.revisionId, version, JSON.stringify(item));
  }
}

test("consolidates committed private and workspace history without changing ciphertext or cursors", async () => {
  using db = new Database(":memory:");
  await priorSchema(db);
  seedLegacyPage(db, "private", 100);
  seedLegacyPage(db, "workspace", 2);
  const history = `SELECT cursor, user_id, mutation_id, item_id, version, ciphertext, workspace_id,
    navigation_changed FROM sync_events ORDER BY cursor`;
  const before = db.query(history).all();
  expect(before).toHaveLength(102);
  db.exec(await Bun.file(new URL(migration, directory)).text());
  expect(db.query(history).all()).toEqual(before);
  expect(db.query("SELECT DISTINCT vault_id FROM sync_events ORDER BY vault_id").values()).toEqual([
    ["private"],
    ["workspace"],
  ]);
  expect(db.query("SELECT name FROM sqlite_schema WHERE name IN ('items', 'item_revisions')").all()).toEqual([]);
});

test("fails before dropping a legacy revision missing from the sync history", async () => {
  using db = new Database(":memory:");
  await priorSchema(db);
  seedLegacyPage(db, "private", 2);
  db.exec("DELETE FROM sync_events WHERE cursor = 1");
  const apply = await Bun.file(new URL(migration, directory)).text();
  expect(() => db.transaction(() => db.exec(apply))()).toThrow("NOT NULL");
  expect(db.query("SELECT id FROM item_revisions").all()).toHaveLength(2);
  expect(db.query("SELECT cursor FROM sync_events").values()).toEqual([[2]]);
});
