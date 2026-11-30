CREATE TABLE `device_approval_requests` (
  `target_device_id` text PRIMARY KEY NOT NULL,
  `user_id` text NOT NULL,
  `session_id` text NOT NULL,
  `request_id` text NOT NULL,
  `request` text NOT NULL,
  `request_mac` text NOT NULL,
  `expires_at` integer NOT NULL,
  `previous_grant_id` text,
  `receipt` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `device_approval_requests_requestId_unique` ON `device_approval_requests` (`request_id`);
--> statement-breakpoint
CREATE INDEX `device_approval_requests_expiry` ON `device_approval_requests` (`expires_at`);
