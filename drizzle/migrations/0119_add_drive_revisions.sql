-- Drive's revision counters (B10 of the macOS plan, docs/macos-app/PLAN.md §7.2): one row per user, raised by
-- `bumpDriveRevisions` (src/lib/drive/revisions.ts) after every write that can change what that user's Drive lists
-- show, so GET /api/drive/items can answer 304 to an app that already holds the page. A trigger cannot do it: who
-- has to be raised follows the folder chain and the subtree, and SQLite allows no CTE in a trigger. A user without
-- a row reads as revision 0. Both tables are internal: never backed up, and a restore gives
-- `drive_revision_state` a new epoch, which every listing's ETag names, so no app keeps a page from before it.
-- Additive: a release without this migration never reads them, and the listing hashes its own body before it.
CREATE TABLE `drive_revisions` (
	`user_id` text PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL DEFAULT 0,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE TABLE `drive_revision_state` (
	`id` integer PRIMARY KEY NOT NULL CHECK (`id` = 1),
	`epoch` text NOT NULL
);

INSERT INTO `drive_revision_state` (`id`, `epoch`) VALUES (1, lower(hex(randomblob(8))));
