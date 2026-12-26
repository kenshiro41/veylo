CREATE TABLE `auth_failure_limits` (
	`key_hash` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`scope` text NOT NULL,
	`failures` integer NOT NULL,
	`window_ends_at` integer NOT NULL,
	`blocked_until` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `auth_failure_limits_user` ON `auth_failure_limits` (`user_id`);
--> statement-breakpoint
CREATE INDEX `auth_failure_limits_expiry` ON `auth_failure_limits` (`window_ends_at`);
