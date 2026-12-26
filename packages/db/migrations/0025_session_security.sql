CREATE TABLE `security_events` (
	`user_id` text NOT NULL,
	`id` integer NOT NULL,
	`kind` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `sessions` ADD `management_id` text NOT NULL DEFAULT '';
--> statement-breakpoint
UPDATE `sessions` SET `management_id` = lower(hex(randomblob(16))) WHERE `management_id` = '';
--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_management_id` ON `sessions` (`management_id`);
--> statement-breakpoint
CREATE TRIGGER session_management_backfill AFTER INSERT ON sessions WHEN NEW.management_id = '' BEGIN
  UPDATE sessions SET management_id = lower(hex(randomblob(16))) WHERE id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER security_events_trim AFTER INSERT ON security_events BEGIN
  DELETE FROM security_events WHERE user_id = NEW.user_id AND id <= NEW.id - 100;
END;
--> statement-breakpoint
CREATE TRIGGER security_sessions_insert AFTER INSERT ON sessions BEGIN
  INSERT INTO security_events (user_id, id, kind, created_at)
  VALUES (NEW.user_id, (SELECT coalesce(max(id), 0) + 1 FROM security_events WHERE user_id = NEW.user_id),
    'login', cast(unixepoch('subsec') * 1000 AS integer));
END;
--> statement-breakpoint
CREATE TRIGGER security_passkeys_insert AFTER INSERT ON passkeys BEGIN
  INSERT INTO security_events (user_id, id, kind, created_at)
  VALUES (NEW.user_id, (SELECT coalesce(max(id), 0) + 1 FROM security_events WHERE user_id = NEW.user_id),
    'passkey_added', cast(unixepoch('subsec') * 1000 AS integer));
END;
--> statement-breakpoint
CREATE TRIGGER security_passkeys_delete AFTER DELETE ON passkeys BEGIN
  INSERT INTO security_events (user_id, id, kind, created_at)
  VALUES (OLD.user_id, (SELECT coalesce(max(id), 0) + 1 FROM security_events WHERE user_id = OLD.user_id),
    'passkey_revoked', cast(unixepoch('subsec') * 1000 AS integer));
END;
--> statement-breakpoint
CREATE TRIGGER security_devices_update AFTER UPDATE OF status ON devices WHEN OLD.status <> NEW.status AND NEW.status IN ('approved', 'revoked') BEGIN
  INSERT INTO security_events (user_id, id, kind, created_at)
  VALUES (NEW.user_id, (SELECT coalesce(max(id), 0) + 1 FROM security_events WHERE user_id = NEW.user_id),
    CASE WHEN NEW.status = 'revoked' THEN 'device_revoked'
         WHEN NEW.approved_by_device_id = NEW.id THEN 'recovery'
         ELSE 'device_approved' END, cast(unixepoch('subsec') * 1000 AS integer));
END;
--> statement-breakpoint
CREATE TRIGGER security_users_update AFTER UPDATE OF recovery_public_key ON users WHEN OLD.recovery_public_key IS NOT NEW.recovery_public_key BEGIN
  INSERT INTO security_events (user_id, id, kind, created_at)
  VALUES (NEW.id, (SELECT coalesce(max(id), 0) + 1 FROM security_events WHERE user_id = NEW.id),
    'recovery_changed', cast(unixepoch('subsec') * 1000 AS integer));
END;
