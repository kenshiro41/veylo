DROP INDEX vaults_user_kind;
--> statement-breakpoint
CREATE INDEX vaults_user_kind ON vaults (user_id, kind);
--> statement-breakpoint
CREATE TABLE workspaces (
  id text PRIMARY KEY NOT NULL REFERENCES vaults(id),
  owner_id text NOT NULL REFERENCES users(id),
  metadata text
);
--> statement-breakpoint
CREATE TABLE workspace_members (
  id text PRIMARY KEY NOT NULL,
  workspace_id text NOT NULL REFERENCES workspaces(id),
  user_id text NOT NULL REFERENCES users(id),
  access text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX workspace_members_user ON workspace_members (workspace_id, user_id);
--> statement-breakpoint
CREATE TABLE workspace_invitations (
  id text PRIMARY KEY NOT NULL,
  workspace_id text NOT NULL REFERENCES workspaces(id),
  token_hash text NOT NULL,
  encrypted_key text NOT NULL,
  expires_at integer NOT NULL
);
--> statement-breakpoint
DROP TRIGGER users_key_projection;
--> statement-breakpoint
CREATE TRIGGER users_key_projection AFTER UPDATE OF bundle ON users BEGIN
  UPDATE vaults SET key_version = (
    SELECT json_extract(v.value, '$.keyVersion') FROM json_each(NEW.bundle, '$.vaults') v
      WHERE json_extract(v.value, '$.id') = vaults.id
  ) WHERE user_id = NEW.id AND kind != 'workspace';
  INSERT INTO vault_keys (id, vault_id, key_version, master, recovery, crypto_version, updated_at)
    SELECT json_extract(v.value, '$.id') || ':' || json_extract(v.value, '$.keyVersion'),
      json_extract(v.value, '$.id'), json_extract(v.value, '$.keyVersion'),
      json_extract(v.value, '$.master'), json_extract(v.value, '$.recovery'), 1,
      CAST(unixepoch('subsec') * 1000 AS INTEGER)
    FROM json_each(NEW.bundle, '$.vaults') v WHERE 1
    ON CONFLICT(id) DO UPDATE SET master = excluded.master, recovery = excluded.recovery, updated_at = excluded.updated_at;
  INSERT INTO vault_keys (id, vault_id, key_version, master, recovery, crypto_version, updated_at)
    SELECT json_extract(v.value, '$.id') || ':' || json_extract(k.value, '$.keyVersion'),
      json_extract(v.value, '$.id'), json_extract(k.value, '$.keyVersion'),
      json_extract(k.value, '$.master'), json_extract(k.value, '$.recovery'), 1,
      CAST(unixepoch('subsec') * 1000 AS INTEGER)
    FROM json_each(NEW.bundle, '$.vaults') v, json_each(v.value, '$.previous') k WHERE 1
    ON CONFLICT(id) DO UPDATE SET master = excluded.master, recovery = excluded.recovery, updated_at = excluded.updated_at;
END;
