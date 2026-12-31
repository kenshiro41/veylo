CREATE INDEX `attachment_attempts_user_created` ON `attachment_attempts` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `attachment_attempts_object` ON `attachment_attempts` (`object_key`);--> statement-breakpoint
CREATE INDEX `attachment_retirements_user_deleted` ON `attachment_retirements` (`user_id`,`deleted_at`);--> statement-breakpoint
CREATE INDEX `attachments_user_object` ON `attachments` (`user_id`,`object_key`);--> statement-breakpoint
CREATE INDEX `attachments_object` ON `attachments` (`object_key`);--> statement-breakpoint
CREATE INDEX `auth_challenges_expiry` ON `auth_challenges` (`expires_at`);--> statement-breakpoint
CREATE INDEX `erasures_pending_retry` ON `erasures` (`retry_at`) WHERE phase = 'pending';--> statement-breakpoint
CREATE INDEX `users_avatar` ON `users` (`avatar_id`) WHERE avatar_id is not null;--> statement-breakpoint
CREATE INDEX `workspace_invitations_workspace_expiry` ON `workspace_invitations` (`workspace_id`,`expires_at`);--> statement-breakpoint
CREATE INDEX `workspace_invitations_expiry` ON `workspace_invitations` (`expires_at`);--> statement-breakpoint
CREATE INDEX `workspace_key_grants_target_user` ON `workspace_key_grants` (`target_user_id`,`workspace_id`);--> statement-breakpoint
CREATE INDEX `workspace_member_profiles_avatar` ON `workspace_member_profiles` (`avatar_id`) WHERE avatar_id is not null;--> statement-breakpoint
CREATE INDEX `workspaces_owner` ON `workspaces` (`owner_id`);