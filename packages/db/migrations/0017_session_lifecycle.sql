ALTER TABLE `sessions` ADD `last_activity_at` integer;--> statement-breakpoint
ALTER TABLE `sessions` ADD `previous_id` text;--> statement-breakpoint
CREATE INDEX `sessions_previous` ON `sessions` (`previous_id`);--> statement-breakpoint
-- Legacy tokens have no trustworthy activity history and may have survived reauthentication.
UPDATE sessions SET expires_at = 0 WHERE expires_at > 0;
