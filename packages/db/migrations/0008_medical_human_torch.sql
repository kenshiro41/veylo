CREATE TABLE `__new_sync_events` (
	`cursor` integer PRIMARY KEY NOT NULL,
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
-- Preserve the ciphertext and external cursor of every committed revision.
INSERT INTO `__new_sync_events` (`cursor`, `user_id`, `vault_id`, `mutation_id`, `item_id`, `version`, `ciphertext`, `workspace_id`, `navigation_changed`)
SELECT e.cursor, e.user_id, (SELECT i.vault_id FROM items i WHERE i.id = e.item_id AND i.user_id = e.user_id),
  e.mutation_id, e.item_id, e.version, e.ciphertext, e.workspace_id, e.navigation_changed
FROM sync_events e;
--> statement-breakpoint
-- Abort on a legacy projection without an identical event before dropping it.
INSERT INTO `__new_sync_events` (`cursor`)
SELECT NULL WHERE EXISTS (
  SELECT 1 FROM items i WHERE NOT EXISTS (
    SELECT 1 FROM sync_events e WHERE e.mutation_id = i.revision_id AND e.item_id = i.id
      AND e.user_id = i.user_id AND e.version = i.version AND e.ciphertext = i.ciphertext
  )
) OR EXISTS (
  SELECT 1 FROM item_revisions r WHERE NOT EXISTS (
    SELECT 1 FROM sync_events e WHERE e.mutation_id = r.id AND e.item_id = r.item_id
      AND e.user_id = r.user_id AND e.version = r.version AND e.ciphertext = r.ciphertext
  )
);
--> statement-breakpoint
DROP TABLE `item_revisions`;--> statement-breakpoint
DROP TABLE `items`;--> statement-breakpoint
DROP TABLE `sync_events`;--> statement-breakpoint
ALTER TABLE `__new_sync_events` RENAME TO `sync_events`;--> statement-breakpoint
CREATE UNIQUE INDEX `sync_events_mutationId_unique` ON `sync_events` (`mutation_id`);--> statement-breakpoint
CREATE INDEX `events_user_scope_cursor` ON `sync_events` (`user_id`,`workspace_id`,`cursor`);--> statement-breakpoint
CREATE INDEX `events_navigation_cursor` ON `sync_events` (`user_id`,`workspace_id`,`cursor`) WHERE navigation_changed = 1;--> statement-breakpoint
CREATE UNIQUE INDEX `events_item_version` ON `sync_events` (`item_id`,`version`);
