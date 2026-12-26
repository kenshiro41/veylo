CREATE TABLE `compromise_targets` (
	`user_id` text NOT NULL,
	`scope_id` text NOT NULL,
	`owner` integer NOT NULL,
	`required_version` integer NOT NULL,
	PRIMARY KEY(`user_id`, `scope_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
-- The recovery generation is independent of ordinary VAK changes. An already
-- configured root can change only with a fresh VAK and a fresh notes VMK.
CREATE TRIGGER users_recovery_generation_guard
BEFORE UPDATE OF bundle, recovery_public_key ON users
WHEN CASE WHEN OLD.recovery_public_key IS NOT NULL AND NEW.recovery_public_key IS NOT OLD.recovery_public_key
  THEN NEW.recovery_public_key IS NULL
    OR NEW.access_key_version IS NOT (OLD.access_key_version + 1)
    OR json_extract(NEW.bundle, '$.passkeyAccess.recoveryVersion') IS NOT
      (coalesce(json_extract(OLD.bundle, '$.passkeyAccess.recoveryVersion'), 1) + 1)
    OR NOT EXISTS (
      SELECT 1 FROM json_each(OLD.bundle, '$.vaults') prior
      JOIN json_each(NEW.bundle, '$.vaults') next ON json_extract(prior.value, '$.id') = json_extract(next.value, '$.id')
      WHERE json_extract(prior.value, '$.kind') = 'notes'
        AND json_extract(next.value, '$.keyVersion') = json_extract(prior.value, '$.keyVersion') + 1
    )
  ELSE coalesce(json_extract(NEW.bundle, '$.passkeyAccess.recoveryVersion'), 1) IS NOT
    coalesce(json_extract(OLD.bundle, '$.passkeyAccess.recoveryVersion'), 1)
  END
BEGIN
  SELECT RAISE(IGNORE);
END;
--> statement-breakpoint
CREATE TRIGGER users_recovery_changed
AFTER UPDATE OF recovery_public_key ON users
WHEN OLD.recovery_public_key IS NOT NULL AND NEW.recovery_public_key IS NOT OLD.recovery_public_key
BEGIN
  DELETE FROM auth_challenges WHERE user_id = NEW.id AND purpose IN ('device-recover', 'register-recovery');
  -- A segmented history now carries all retired VMKs. Retire only redundant
  -- projections from the previous root, never the authenticated segments.
  DELETE FROM vault_keys WHERE EXISTS (
    SELECT 1 FROM json_each(NEW.bundle, '$.vaults') v
    WHERE json_extract(v.value, '$.id') = vault_keys.vault_id
      AND json_type(v.value, '$.history') = 'object'
      AND json_extract(v.value, '$.keyVersion') > vault_keys.key_version
  );
  -- Distribution before the personal cutoff cannot count as remediation.
  INSERT INTO compromise_targets (user_id, scope_id, owner, required_version)
    SELECT m.user_id, v.id, (v.user_id = m.user_id), v.key_version + 1
    FROM workspace_members m JOIN vaults v ON v.id = m.workspace_id
    WHERE m.user_id = NEW.id AND v.kind = 'workspace' AND v.deleted = 0
      AND EXISTS (
        SELECT 1 FROM compromise_targets WHERE user_id = NEW.id AND scope_id = ''
          AND required_version = json_extract(NEW.bundle, '$.passkeyAccess.recoveryVersion')
      )
    ON CONFLICT(user_id, scope_id) DO UPDATE SET required_version = excluded.required_version;
END;
--> statement-breakpoint
-- Keep the immutable historical generation set and digest chain. Only the
-- recovery envelopes may be replaced in an authenticated root change.
DROP TRIGGER users_personal_history_guard;
--> statement-breakpoint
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
        OR (OLD.recovery_public_key IS NEW.recovery_public_key AND
          json_extract(next.value, '$.legacyRecovery') IS NOT json_extract(prior.value, '$.legacyRecovery'))
        OR json_array_length(next.value, '$.legacyRecovery') IS NOT json_array_length(prior.value, '$.legacyRecovery')
        OR EXISTS (
          SELECT json_extract(entry.value, '$.keyVersion') FROM json_each(prior.value, '$.legacyRecovery') entry
          EXCEPT
          SELECT json_extract(entry.value, '$.keyVersion') FROM json_each(next.value, '$.legacyRecovery') entry
        )
        OR (json_extract(next.value, '$.keyVersion') = json_extract(prior.value, '$.keyVersion')
          AND (json_extract(next.value, '$.history') IS NOT json_extract(prior.value, '$.history')
            OR (OLD.recovery_public_key IS NEW.recovery_public_key AND
              json_extract(next.value, '$.recovery') IS NOT json_extract(prior.value, '$.recovery'))))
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
            CASE WHEN OLD.recovery_public_key IS NEW.recovery_public_key THEN json_extract(legacy.value, '$.recovery.iv') END, CASE WHEN OLD.recovery_public_key IS NEW.recovery_public_key THEN json_extract(legacy.value, '$.recovery.data') END
            FROM json_each(prior.value, '$.previous') legacy
          UNION ALL
          SELECT json_extract(prior.value, '$.keyVersion'),
            CASE WHEN OLD.recovery_public_key IS NEW.recovery_public_key THEN json_extract(prior.value, '$.recovery.iv') END, CASE WHEN OLD.recovery_public_key IS NEW.recovery_public_key THEN json_extract(prior.value, '$.recovery.data') END
          EXCEPT
          SELECT json_extract(stored.value, '$.keyVersion'),
            CASE WHEN OLD.recovery_public_key IS NEW.recovery_public_key THEN json_extract(stored.value, '$.recovery.iv') END, CASE WHEN OLD.recovery_public_key IS NEW.recovery_public_key THEN json_extract(stored.value, '$.recovery.data') END
            FROM json_each(next.value, '$.legacyRecovery') stored
        )
      )
    )
)
BEGIN
  SELECT RAISE(IGNORE);
END;
