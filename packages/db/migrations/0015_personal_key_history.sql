-- The publishing statement must own the generation and preserve the authenticated lineage.
CREATE TRIGGER users_personal_history_guard
BEFORE UPDATE OF bundle ON users
WHEN EXISTS (
  SELECT 1
    FROM json_each(OLD.bundle, '$.vaults') prior
    JOIN json_each(NEW.bundle, '$.vaults') next
      ON json_extract(next.value, '$.id') = json_extract(prior.value, '$.id')
   WHERE (
      json_type(next.value, '$.history') IS 'object'
      AND (
        json_extract(next.value, '$.history.head.keyVersion') IS NOT json_extract(next.value, '$.keyVersion')
        OR json_extract(next.value, '$.history.kind') IS NOT 'personal'
        OR json_extract(next.value, '$.history.vaultId') IS NOT json_extract(next.value, '$.id')
        OR coalesce(json_array_length(next.value, '$.previous'), 0) <> 0
      )
    ) OR (
      json_type(prior.value, '$.history') IS 'object'
      AND (
        json_type(next.value, '$.history') IS NOT 'object'
        OR json_extract(next.value, '$.legacyRecovery') IS NOT json_extract(prior.value, '$.legacyRecovery')
        OR (json_extract(next.value, '$.keyVersion') = json_extract(prior.value, '$.keyVersion')
          AND (json_extract(next.value, '$.history') IS NOT json_extract(prior.value, '$.history')
            OR json_extract(next.value, '$.recovery') IS NOT json_extract(prior.value, '$.recovery')))
        OR (json_extract(next.value, '$.keyVersion') > json_extract(prior.value, '$.keyVersion')
          AND (json_extract(next.value, '$.history.previous.keyVersion') IS NOT json_extract(prior.value, '$.keyVersion')
            OR json_extract(next.value, '$.history.previous.digest') IS NOT json_extract(prior.value, '$.history.head.digest')))
      )
    ) OR (
      json_type(prior.value, '$.history') IS NOT 'object'
      AND json_type(next.value, '$.history') IS 'object'
      AND (
        json_extract(next.value, '$.keyVersion') IS NOT (json_extract(prior.value, '$.keyVersion') + 1)
        OR json_type(next.value, '$.history.previous') IS NOT 'null'
        OR json_array_length(next.value, '$.legacyRecovery') IS NOT (coalesce(json_array_length(prior.value, '$.previous'), 0) + 1)
        OR EXISTS (
          SELECT json_extract(legacy.value, '$.keyVersion'),
            json_extract(legacy.value, '$.recovery.iv'), json_extract(legacy.value, '$.recovery.data')
            FROM json_each(prior.value, '$.previous') legacy
          UNION ALL
          SELECT json_extract(prior.value, '$.keyVersion'),
            json_extract(prior.value, '$.recovery.iv'), json_extract(prior.value, '$.recovery.data')
          EXCEPT
          SELECT json_extract(stored.value, '$.keyVersion'),
            json_extract(stored.value, '$.recovery.iv'), json_extract(stored.value, '$.recovery.data')
            FROM json_each(next.value, '$.legacyRecovery') stored
        )
      )
    )
)
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER users_publish_personal_history
AFTER UPDATE OF bundle ON users BEGIN
  INSERT INTO key_history_segments (vault_id, key_version, segment)
    SELECT json_extract(next.value, '$.id'), json_extract(next.value, '$.keyVersion'),
      json_extract(next.value, '$.history')
    FROM json_each(NEW.bundle, '$.vaults') next
    JOIN json_each(OLD.bundle, '$.vaults') prior
      ON json_extract(prior.value, '$.id') = json_extract(next.value, '$.id')
    WHERE json_type(next.value, '$.history') IS 'object'
      AND json_extract(next.value, '$.keyVersion') > json_extract(prior.value, '$.keyVersion');
END;
