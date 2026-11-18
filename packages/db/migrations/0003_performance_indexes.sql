CREATE INDEX `sessions_user_expires` ON `sessions` (`user_id`,`expires_at`);
--> statement-breakpoint
DROP INDEX `sessions_user`;
--> statement-breakpoint
CREATE INDEX `workspace_members_by_user` ON `workspace_members` (`user_id`);
