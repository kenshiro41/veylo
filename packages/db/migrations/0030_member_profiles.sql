ALTER TABLE `users` ADD COLUMN `encrypted_avatar` text;
--> statement-breakpoint
ALTER TABLE `users` ADD COLUMN `avatar_id` text;
--> statement-breakpoint
CREATE TABLE `workspace_member_profiles` (
	`workspace_id` text NOT NULL,
	`user_id` text NOT NULL,
	`key_version` integer NOT NULL,
	`revision` integer NOT NULL,
	`ciphertext` text NOT NULL,
	`avatar_id` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `user_id`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `workspace_member_profiles_user` ON `workspace_member_profiles` (`user_id`);
