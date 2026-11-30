DROP TRIGGER users_key_projection;
--> statement-breakpoint
CREATE TRIGGER users_key_projection AFTER UPDATE OF bundle ON users BEGIN
  SELECT RAISE(ABORT, 'VAULT_OWNERSHIP_MISMATCH')
    WHERE EXISTS (
      SELECT 1 FROM json_each(NEW.bundle, '$.vaults') v
      WHERE NOT EXISTS (
        SELECT 1 FROM vaults
        WHERE vaults.id = json_extract(v.value, '$.id')
          AND vaults.user_id = NEW.id
          AND vaults.kind != 'workspace'
      )
    );
  SELECT RAISE(ABORT, 'INVALID_KEY_VERSION_HISTORY')
    WHERE EXISTS (
      SELECT 1 FROM json_each(NEW.bundle, '$.vaults') v, json_each(v.value, '$.previous') k
      WHERE json_extract(k.value, '$.keyVersion') >= json_extract(v.value, '$.keyVersion')
         OR json_extract(k.value, '$.keyVersion') < 1
    )
    OR EXISTS (
      SELECT 1 FROM json_each(NEW.bundle, '$.vaults') v
      WHERE (
        SELECT COUNT(*) FROM json_each(v.value, '$.previous') k
      ) != (
        SELECT COUNT(DISTINCT json_extract(k.value, '$.keyVersion'))
        FROM json_each(v.value, '$.previous') k
      )
    );
  UPDATE vaults SET key_version = (
    SELECT json_extract(v.value, '$.keyVersion') FROM json_each(NEW.bundle, '$.vaults') v
      WHERE json_extract(v.value, '$.id') = vaults.id
  ) WHERE user_id = NEW.id AND kind != 'workspace'
    AND EXISTS (
      SELECT 1 FROM json_each(NEW.bundle, '$.vaults') v
        WHERE json_extract(v.value, '$.id') = vaults.id
    );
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
