ALTER TABLE `workspace_members` ADD `joined_key_version` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
-- Legacy key rotation removed all non-owner members. Active members joined the current generation.
UPDATE `workspace_members`
SET `joined_key_version` = (SELECT `key_version` FROM `vaults` WHERE `id` = `workspace_members`.`workspace_id`)
WHERE `user_id` <> (SELECT `user_id` FROM `vaults` WHERE `id` = `workspace_members`.`workspace_id` AND `kind` = 'workspace');
