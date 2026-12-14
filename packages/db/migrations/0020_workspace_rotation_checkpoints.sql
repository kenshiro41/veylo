CREATE TABLE `workspace_rotation_checkpoints` (
  `workspace_id` text NOT NULL REFERENCES `workspaces`(`id`),
  `key_version` integer NOT NULL,
  `digest` text NOT NULL,
  `checkpoint` text NOT NULL,
  PRIMARY KEY(`workspace_id`, `key_version`)
);
