ALTER TABLE `sync_events` ADD `workspace_id` text;--> statement-breakpoint
UPDATE sync_events
SET workspace_id = (SELECT i.vault_id FROM items i WHERE i.id = sync_events.item_id)
WHERE item_id IN (SELECT i.id FROM items i JOIN vaults v ON v.id = i.vault_id WHERE v.kind = 'workspace');
--> statement-breakpoint
DROP INDEX `events_user_cursor`;--> statement-breakpoint
CREATE INDEX `events_user_scope_cursor` ON `sync_events` (`user_id`,`workspace_id`,`cursor`);--> statement-breakpoint
DROP TRIGGER items_insert_event;--> statement-breakpoint
DROP TRIGGER items_update_event;--> statement-breakpoint
CREATE TRIGGER items_insert_event AFTER INSERT ON items BEGIN
  INSERT INTO item_revisions (id, item_id, user_id, version, ciphertext, created_at)
    VALUES (NEW.revision_id, NEW.id, NEW.user_id, NEW.version, NEW.ciphertext, NEW.updated_at);
  INSERT INTO sync_events (user_id, workspace_id, mutation_id, item_id, version, ciphertext, created_at)
    VALUES (NEW.user_id, (SELECT id FROM vaults WHERE id = NEW.vault_id AND kind = 'workspace'),
      NEW.revision_id, NEW.id, NEW.version, NEW.ciphertext, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER items_update_event AFTER UPDATE ON items BEGIN
  INSERT INTO item_revisions (id, item_id, user_id, version, ciphertext, created_at)
    VALUES (NEW.revision_id, NEW.id, NEW.user_id, NEW.version, NEW.ciphertext, NEW.updated_at);
  INSERT INTO sync_events (user_id, workspace_id, mutation_id, item_id, version, ciphertext, created_at)
    VALUES (NEW.user_id, (SELECT id FROM vaults WHERE id = NEW.vault_id AND kind = 'workspace'),
      NEW.revision_id, NEW.id, NEW.version, NEW.ciphertext, NEW.updated_at);
END;
