CREATE TRIGGER items_insert_event AFTER INSERT ON items BEGIN
  INSERT INTO item_revisions (id, item_id, user_id, version, ciphertext, created_at)
    VALUES (NEW.revision_id, NEW.id, NEW.user_id, NEW.version, NEW.ciphertext, NEW.updated_at);
  INSERT INTO sync_events (user_id, mutation_id, item_id, version, ciphertext, created_at)
    VALUES (NEW.user_id, NEW.revision_id, NEW.id, NEW.version, NEW.ciphertext, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER items_update_event AFTER UPDATE ON items BEGIN
  INSERT INTO item_revisions (id, item_id, user_id, version, ciphertext, created_at)
    VALUES (NEW.revision_id, NEW.id, NEW.user_id, NEW.version, NEW.ciphertext, NEW.updated_at);
  INSERT INTO sync_events (user_id, mutation_id, item_id, version, ciphertext, created_at)
    VALUES (NEW.user_id, NEW.revision_id, NEW.id, NEW.version, NEW.ciphertext, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER users_key_projection AFTER UPDATE OF bundle ON users BEGIN
  UPDATE vaults SET key_version = (
    SELECT json_extract(v.value, '$.keyVersion') FROM json_each(NEW.bundle, '$.vaults') v
      WHERE json_extract(v.value, '$.id') = vaults.id
  ) WHERE user_id = NEW.id;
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
