ALTER TABLE `workspace_invitations` ADD `role` text DEFAULT 'editor' NOT NULL;--> statement-breakpoint
ALTER TABLE `workspace_members` ADD `role` text DEFAULT 'editor' NOT NULL;