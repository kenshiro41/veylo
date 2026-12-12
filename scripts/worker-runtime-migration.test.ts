import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { encryptedItem } from "../tests/fixtures/encrypted";

const directory = new URL("../packages/db/migrations/", import.meta.url);
const migration = "0008_medical_human_torch.sql";

async function priorSchema(db: Database, nextMigration = migration) {
  db.exec("PRAGMA foreign_keys = ON");
  const files = (await readdir(directory)).filter((file) => file.endsWith(".sql")).toSorted();
  for (const file of files.slice(0, files.indexOf(nextMigration))) {
    db.exec(await Bun.file(new URL(file, directory)).text());
  }
  db.exec(`INSERT INTO users (id, bundle, created_at) VALUES ('owner', '{}', 0);
    INSERT INTO vaults (id, user_id, kind, key_version, updated_at) VALUES
      ('private', 'owner', 'notes', 1, 0), ('workspace', 'owner', 'workspace', 1, 0);`);
}

test("preserves workspace data and backfills joined generations across migrations 0017 through 0019", async () => {
  using db = new Database(":memory:");
  const nextMigration = "0017_workspace_rotation_pending.sql";
  await priorSchema(db, nextMigration);
  db.exec(`INSERT INTO users (id, bundle, created_at) VALUES ('member', '{}', 0);
    UPDATE vaults SET key_version = 3 WHERE id = 'workspace';
    INSERT INTO workspaces (id, owner_id, metadata) VALUES ('workspace', 'owner', '"name"');
    INSERT INTO workspace_members (id, workspace_id, user_id, access, role)
      VALUES ('owner-membership', 'workspace', 'owner', '"owner-wrap"', 'editor'),
             ('rejoined-membership', 'workspace', 'member', '"rejoined-wrap"', 'viewer');
    INSERT INTO workspace_invitations (id, workspace_id, token_hash, encrypted_key, expires_at, role)
      VALUES ('invitation', 'workspace', 'hash', '"encrypted-key"', 10, 'viewer');`);
  const invitations = db.query("SELECT * FROM workspace_invitations").all();
  db.exec(await Bun.file(new URL(nextMigration, directory)).text());
  db.exec(await Bun.file(new URL("0018_workspace_membership_fence.sql", directory)).text());
  expect(db.query("SELECT * FROM workspaces").all()).toEqual([
    { id: "workspace", owner_id: "owner", metadata: '"name"', rotation_pending: 0 },
  ]);
  expect(db.query("SELECT * FROM workspace_members ORDER BY id").all()).toEqual([
    {
      id: "owner-membership",
      workspace_id: "workspace",
      user_id: "owner",
      access: '"owner-wrap"',
      role: "editor",
      joined_key_version: 1,
    },
    {
      id: "rejoined-membership",
      workspace_id: "workspace",
      user_id: "member",
      access: '"rejoined-wrap"',
      role: "viewer",
      joined_key_version: 3,
    },
  ]);
  expect(db.query("SELECT * FROM workspace_invitations").all()).toEqual(invitations);
  const memberships = db.query("SELECT * FROM workspace_members").all();
  db.exec(await Bun.file(new URL("0019_workspace_key_distribution.sql", directory)).text());
  expect(db.query("SELECT * FROM workspace_members").all()).toEqual(memberships);
  expect(db.query("SELECT * FROM workspace_invitations").all()).toEqual(invitations);
  expect(db.query("SELECT * FROM workspace_key_grants").all()).toEqual([]);
  expect(db.query("SELECT * FROM workspaces").all()).toEqual([
    {
      id: "workspace",
      owner_id: "owner",
      metadata: '"name"',
      rotation_pending: 0,
      last_rotation_commit: null,
      last_rotation_digest: null,
      last_rotation_checkpoint: null,
    },
  ]);
  expect(
    db
      .query(
        "SELECT name FROM pragma_table_info('workspace_key_grants') ORDER BY cid",
      )
      .values(),
  ).toEqual([
    ["id"],
    ["workspace_id"],
    ["key_version"],
    ["membership_id"],
    ["target_user_id"],
    ["target_device_id"],
    ["target_key_fingerprint"],
    ["approver_device_id"],
    ["approver_sign_public_key"],
    ["approver_key_fingerprint"],
    ["suite"],
    ["ephemeral_public_key"],
    ["wrapped_key"],
    ["signature"],
    ["created_at"],
  ]);
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
});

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
