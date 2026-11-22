CREATE TABLE `device_key_grants` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`target_device_id` text NOT NULL,
	`approver_device_id` text NOT NULL,
	`approver_kind` text NOT NULL,
	`access_key_version` integer NOT NULL,
	`ephemeral_public_key` text NOT NULL,
	`wrapped_key` text NOT NULL,
	`signature` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_device_id`) REFERENCES `devices`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`approver_device_id`) REFERENCES `devices`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `device_key_grants_target` ON `device_key_grants` (`target_device_id`);--> statement-breakpoint
CREATE INDEX `device_key_grants_user` ON `device_key_grants` (`user_id`);--> statement-breakpoint
ALTER TABLE `devices` ADD `sign_public_key` text;--> statement-breakpoint
ALTER TABLE `devices` ADD `encrypt_public_key` text;--> statement-breakpoint
ALTER TABLE `devices` ADD `key_fingerprint` text;--> statement-breakpoint
ALTER TABLE `devices` ADD `approved_at` integer;--> statement-breakpoint
ALTER TABLE `devices` ADD `approved_by_device_id` text;--> statement-breakpoint
ALTER TABLE `passkeys` ADD `name` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `passkeys` ADD `device_type` text;--> statement-breakpoint
ALTER TABLE `passkeys` ADD `backed_up` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `passkeys` ADD `last_used_at` integer;--> statement-breakpoint
ALTER TABLE `sessions` ADD `credential_id` text;--> statement-breakpoint
ALTER TABLE `users` ADD `recovery_public_key` text;--> statement-breakpoint
ALTER TABLE `users` ADD `access_key_version` integer DEFAULT 1 NOT NULL;