ALTER TABLE `sync_events` ADD `navigation_changed` integer DEFAULT true NOT NULL;--> statement-breakpoint
CREATE INDEX `events_navigation_cursor` ON `sync_events` (`user_id`,`workspace_id`,`cursor`) WHERE navigation_changed = 1;--> statement-breakpoint
CREATE INDEX `events_item_version` ON `sync_events` (`item_id`,`version`);
--> statement-breakpoint
DROP TRIGGER items_update_event;
--> statement-breakpoint
CREATE TRIGGER items_update_event AFTER UPDATE ON items BEGIN
  INSERT INTO item_revisions (id, item_id, user_id, version, ciphertext, created_at)
    VALUES (NEW.revision_id, NEW.id, NEW.user_id, NEW.version, NEW.ciphertext, NEW.updated_at);
  INSERT INTO sync_events (user_id, workspace_id, mutation_id, item_id, version, ciphertext, created_at, navigation_changed)
    VALUES (NEW.user_id, (SELECT id FROM vaults WHERE id = NEW.vault_id AND kind = 'workspace'),
      NEW.revision_id, NEW.id, NEW.version, NEW.ciphertext, NEW.updated_at,
      json_extract(NEW.ciphertext, '$.navigation') IS NULL OR NEW.deleted <> OLD.deleted OR
      NEW.key_version <> OLD.key_version OR
      json_extract(NEW.ciphertext, '$.navigation') IS NOT json_extract(OLD.ciphertext, '$.navigation'));
END;
