-- Addresses that bounced or complained (ported from upstream Mailflare #376): a per-user list, filled from returned
-- mail only (a hard bounce report or a complaint report about a message that user sent to that address in the last
-- 30 days). A send to a listed address is refused until the user confirms it. Additive: a new table, nothing else
-- changes; a release without this migration reads the list as empty. Backed up with the accounts.
CREATE TABLE `email_suppressions` (`id` text PRIMARY KEY NOT NULL, `user_id` text NOT NULL REFERENCES `users`(`id`) ON DELETE cascade, `address` text NOT NULL, `reason` text NOT NULL, `detail` text, `report_message_id` text REFERENCES `messages`(`id`) ON DELETE set null, `report_count` integer DEFAULT 1 NOT NULL, `created_at` integer NOT NULL, `updated_at` integer NOT NULL);--> statement-breakpoint
CREATE UNIQUE INDEX `email_suppressions_user_address_idx` ON `email_suppressions` (`user_id`,`address`);--> statement-breakpoint
CREATE INDEX `email_suppressions_report_idx` ON `email_suppressions` (`report_message_id`);
