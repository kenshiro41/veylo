CREATE TABLE `attachment_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`object_key` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `erasures` (
	`user_id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
	`session_id` text,
	`device_id` text,
	`management_id` text,
	`snapshot` text,
	`expires_at` integer NOT NULL,
	`phase` text NOT NULL,
	`secret_hash` text,
	`retry_at` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `erasures_requestId_unique` ON `erasures` (`request_id`);--> statement-breakpoint
CREATE TABLE `__new_sync_events` (
	`cursor` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`vault_id` text NOT NULL,
	`mutation_id` text NOT NULL,
	`item_id` text NOT NULL,
	`version` integer NOT NULL,
	`ciphertext` text NOT NULL,
	`workspace_id` text,
	`navigation_changed` integer DEFAULT true NOT NULL,
	FOREIGN KEY (`vault_id`) REFERENCES `vaults`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_sync_events`("cursor", "user_id", "vault_id", "mutation_id", "item_id", "version", "ciphertext", "workspace_id", "navigation_changed") SELECT "cursor", "user_id", "vault_id", "mutation_id", "item_id", "version", "ciphertext", "workspace_id", "navigation_changed" FROM `sync_events`;--> statement-breakpoint
DROP TABLE `sync_events`;--> statement-breakpoint
ALTER TABLE `__new_sync_events` RENAME TO `sync_events`;--> statement-breakpoint
CREATE UNIQUE INDEX `sync_events_mutationId_unique` ON `sync_events` (`mutation_id`);--> statement-breakpoint
CREATE INDEX `events_user_scope_cursor` ON `sync_events` (`user_id`,`workspace_id`,`cursor`);--> statement-breakpoint
CREATE INDEX `events_navigation_cursor` ON `sync_events` (`user_id`,`workspace_id`,`cursor`) WHERE navigation_changed = 1;--> statement-breakpoint
CREATE UNIQUE INDEX `events_item_version` ON `sync_events` (`item_id`,`version`);
--> statement-breakpoint
-- The authorization fence and receipt must never commit separately.
CREATE TRIGGER erasure_revoke AFTER UPDATE OF phase ON erasures
WHEN OLD.phase = 'authorized' AND NEW.phase = 'pending' BEGIN
  DELETE FROM sessions WHERE user_id = NEW.user_id;
  DELETE FROM shares WHERE user_id = NEW.user_id AND vault_id IN (SELECT id FROM vaults WHERE user_id = NEW.user_id);
  DELETE FROM device_approval_requests WHERE user_id = NEW.user_id;
  DELETE FROM device_key_grants WHERE user_id = NEW.user_id;
  DELETE FROM registration_key_history WHERE challenge_id IN
    (SELECT id FROM auth_challenges WHERE user_id = NEW.user_id);
  DELETE FROM auth_challenges WHERE user_id = NEW.user_id;
  DELETE FROM passkeys WHERE user_id = NEW.user_id;
  UPDATE devices SET status = 'revoked' WHERE user_id = NEW.user_id;
END;
--> statement-breakpoint
CREATE TRIGGER erasure_block_login BEFORE INSERT ON sessions
WHEN EXISTS (SELECT 1 FROM erasures WHERE user_id = NEW.user_id AND phase IN ('pending','complete'))
BEGIN SELECT RAISE(ABORT, 'SESSION_EXPIRED'); END;
--> statement-breakpoint
CREATE TRIGGER erasure_block_reuse BEFORE INSERT ON users
WHEN EXISTS (SELECT 1 FROM erasures WHERE user_id = NEW.id AND phase IN ('pending','complete'))
BEGIN SELECT RAISE(ABORT, 'ACCOUNT_CLOSED'); END;
--> statement-breakpoint
-- FK failures roll back the completion receipt together with all cleanup.
CREATE TRIGGER erasure_finish AFTER UPDATE OF phase ON erasures
WHEN OLD.phase = 'pending' AND NEW.phase = 'complete' BEGIN
  DELETE FROM workspace_invitations WHERE workspace_id IN (SELECT id FROM workspaces WHERE owner_id = NEW.user_id);
  DELETE FROM workspace_rotation_checkpoints WHERE workspace_id IN (SELECT id FROM workspaces WHERE owner_id = NEW.user_id);
  DELETE FROM workspace_recovery WHERE workspace_id IN (SELECT id FROM workspaces WHERE owner_id = NEW.user_id) AND owner_id = NEW.user_id;
  DELETE FROM workspace_key_grants WHERE workspace_id IN (SELECT id FROM workspaces WHERE owner_id = NEW.user_id);
  DELETE FROM workspace_members WHERE user_id = NEW.user_id AND workspace_id IN (SELECT id FROM workspaces WHERE owner_id = NEW.user_id);
  DELETE FROM workspaces WHERE owner_id = NEW.user_id;
  DELETE FROM write_budgets WHERE scope IN ('event:actor:' || NEW.user_id, 'file:actor:' || NEW.user_id)
    OR scope IN (SELECT 'event:vault:' || id FROM vaults WHERE user_id = NEW.user_id)
    OR scope IN (SELECT 'file:vault:' || id FROM vaults WHERE user_id = NEW.user_id);
  DELETE FROM key_history_segments WHERE vault_id IN (SELECT id FROM vaults WHERE user_id = NEW.user_id);
  DELETE FROM vault_keys WHERE vault_id IN (SELECT id FROM vaults WHERE user_id = NEW.user_id);
  DELETE FROM vaults WHERE user_id = NEW.user_id;
  DELETE FROM compromise_targets WHERE user_id = NEW.user_id;
  DELETE FROM auth_failure_limits WHERE user_id = NEW.user_id;
  DELETE FROM devices WHERE user_id = NEW.user_id;
  DELETE FROM users WHERE id = NEW.user_id;
END;
