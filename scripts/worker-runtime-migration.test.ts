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

test("expires legacy sessions while preserving workspace grants, key history and ciphertext", async () => {
  using db = new Database(":memory:");
  const name = "0021_session_lifecycle.sql";
  await priorSchema(db, name);
  db.exec(`INSERT INTO devices (id,user_id,token_hash,name,status,created_at,last_seen_at)
    VALUES ('dev','owner','hash','browser','approved',1,1);
    INSERT INTO passkeys (id,user_id,public_key,counter,transports,created_at)
    VALUES ('pk','owner','pub',0,'[]',1);
    INSERT INTO workspaces (id, owner_id, metadata, rotation_pending) VALUES ('workspace','owner','{}',1);
    INSERT INTO workspace_members (id, workspace_id, user_id, access, role)
      VALUES ('membership','workspace','owner','"wrapped"','editor');
    INSERT INTO workspace_key_grants VALUES
      ('grant','workspace',1,'membership','owner','dev','fp','dev','pub','fp','suite','key','wrapped','sig',1);
    INSERT INTO workspace_rotation_checkpoints VALUES ('workspace',1,'digest','checkpoint');
    INSERT INTO key_history_segments VALUES ('workspace',1,'segment');
    INSERT INTO sync_events (user_id,vault_id,mutation_id,item_id,version,ciphertext,workspace_id)
      VALUES ('owner','workspace','mutation','page',1,'ciphertext','workspace');
    INSERT INTO sessions (id,user_id,device_id,credential_id,expires_at,reauth_at,created_at)
    VALUES ('old','owner','dev','pk',9999999999999,1,1)`);
  const durable = () =>
    ["users", "devices", "passkeys", "vaults", "workspaces", "workspace_members", "workspace_key_grants", "workspace_rotation_checkpoints", "key_history_segments", "sync_events"].map((table) =>
      db.query(`SELECT * FROM ${table}`).all(),
    );
  const before = durable();
  db.exec(await Bun.file(new URL(name, directory)).text());
  db.exec(await Bun.file(new URL("0022_recovery_management.sql", directory)).text());
  expect(db.query("SELECT * FROM compromise_targets").all()).toEqual([]);
  expect(db.query("SELECT id,expires_at FROM sessions").values()).toEqual([["old", 0]]);
  expect(durable()).toEqual(before);
});
