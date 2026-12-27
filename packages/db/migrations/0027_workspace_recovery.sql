CREATE TABLE `workspace_recovery` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`key_version` integer NOT NULL,
	`checkpoint_digest` text NOT NULL,
	`recovery_version` integer NOT NULL,
	`wrapped_key` text NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `workspace_recovery_owner` ON `workspace_recovery` (`owner_id`);