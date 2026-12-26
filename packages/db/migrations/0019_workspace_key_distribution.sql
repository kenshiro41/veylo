ALTER TABLE `workspaces` ADD `last_rotation_commit` text;
--> statement-breakpoint
ALTER TABLE `workspaces` ADD `last_rotation_digest` text;
--> statement-breakpoint
ALTER TABLE `workspaces` ADD `last_rotation_checkpoint` text;
--> statement-breakpoint
CREATE TABLE `workspace_key_grants` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`key_version` integer NOT NULL,
	`membership_id` text NOT NULL,
	`target_user_id` text NOT NULL,
	`target_device_id` text NOT NULL,
	`target_key_fingerprint` text NOT NULL,
	`approver_device_id` text NOT NULL,
	`approver_sign_public_key` text NOT NULL,
	`approver_key_fingerprint` text NOT NULL,
	`suite` text NOT NULL,
	`ephemeral_public_key` text NOT NULL,
	`wrapped_key` text NOT NULL,
	`signature` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_device_id`) REFERENCES `devices`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workspace_key_grants_target` ON `workspace_key_grants` (`workspace_id`,`target_device_id`);
--> statement-breakpoint
CREATE INDEX `workspace_key_grants_membership` ON `workspace_key_grants` (`workspace_id`,`membership_id`);
