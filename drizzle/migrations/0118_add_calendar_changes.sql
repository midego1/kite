-- The calendar's change log (B9 of the macOS plan, docs/macos-app/PLAN.md §7.2): one row per insert, update or delete
-- of a calendar event, written by the triggers below, so every writer (the routes, Booking, Money Watch reminders,
-- the assistant, MCP tools, the time zone freeze, a restore) is logged without code of its own. An app reads it with
-- GET /api/calendar/changes?since=<state>. Rows are pruned after 30 days by the daily run, which raises `pruned_seq`
-- in the same batch, so a state older than what is left answers `cannotCalculateChanges`. Both tables are internal:
-- never backed up, and a restore gives `calendar_change_state` a new epoch, which ends every client's state.
-- Additive: a release without this migration never reads them, and the changes route answers 409 before it.
CREATE TABLE `calendar_changes` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`event_id` text NOT NULL,
	`kind` text NOT NULL,
	`created_at` integer NOT NULL
);

CREATE INDEX `calendar_changes_user_seq_idx` ON `calendar_changes` (`user_id`, `seq`);

CREATE INDEX `calendar_changes_created_idx` ON `calendar_changes` (`created_at`);

CREATE TABLE `calendar_change_state` (
	`id` integer PRIMARY KEY NOT NULL CHECK (`id` = 1),
	`epoch` text NOT NULL,
	`pruned_seq` integer NOT NULL DEFAULT 0
);

INSERT INTO `calendar_change_state` (`id`, `epoch`, `pruned_seq`) VALUES (1, lower(hex(randomblob(8))), 0);

CREATE TRIGGER `calendar_changes_ai` AFTER INSERT ON `calendar_events` BEGIN
	INSERT INTO calendar_changes (user_id, event_id, kind, created_at)
	VALUES (NEW.user_id, NEW.id, 'changed', CAST(strftime('%s', 'now') AS integer));
END;

CREATE TRIGGER `calendar_changes_au` AFTER UPDATE ON `calendar_events` BEGIN
	INSERT INTO calendar_changes (user_id, event_id, kind, created_at)
	SELECT OLD.user_id, OLD.id, 'removed', CAST(strftime('%s', 'now') AS integer)
	WHERE OLD.id IS NOT NEW.id OR OLD.user_id IS NOT NEW.user_id;
	INSERT INTO calendar_changes (user_id, event_id, kind, created_at)
	VALUES (NEW.user_id, NEW.id, 'changed', CAST(strftime('%s', 'now') AS integer));
END;

CREATE TRIGGER `calendar_changes_ad` AFTER DELETE ON `calendar_events` BEGIN
	INSERT INTO calendar_changes (user_id, event_id, kind, created_at)
	VALUES (OLD.user_id, OLD.id, 'removed', CAST(strftime('%s', 'now') AS integer));
END;
