CREATE TABLE `registration_key_history` (
	`challenge_id` text NOT NULL,
	`vault_id` text NOT NULL,
	`key_version` integer NOT NULL,
	`segment` text NOT NULL,
	`expires_at` integer NOT NULL,
	PRIMARY KEY(`challenge_id`, `vault_id`, `key_version`)
);
--> statement-breakpoint
CREATE INDEX `registration_key_history_expiry` ON `registration_key_history` (`expires_at`);