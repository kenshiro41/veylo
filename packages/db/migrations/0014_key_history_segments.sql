CREATE TABLE `key_history_segments` (
	`vault_id` text NOT NULL,
	`key_version` integer NOT NULL,
	`segment` text NOT NULL,
	PRIMARY KEY(`vault_id`, `key_version`),
	FOREIGN KEY (`vault_id`) REFERENCES `vaults`(`id`) ON UPDATE no action ON DELETE no action
);
