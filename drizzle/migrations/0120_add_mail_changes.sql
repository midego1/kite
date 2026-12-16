-- The mail change log (B2 of the macOS plan, docs/macos-app/PLAN.md §2.6): one row per change of an email, a folder, a
-- mailbox or a mailbox's sharing, written by the triggers below, so every writer (delivery, sends, the web, JMAP, the
-- assistant, MCP, imports, synced accounts, Screener, a restore) is logged without code of its own. JMAP's
-- Email/changes, Thread/changes and Mailbox/changes read it (src/lib/jmap/changes.ts). Rows are pruned after 30 days by
-- the daily run, which first records in `mail_change_floors` the newest row it deletes per mailbox, so a state older
-- than what is left of its mailboxes answers `cannotCalculateChanges`. All three tables are internal: never backed up,
-- and a restore gives `mail_change_state` a new epoch, which ends every client's state.
-- Additive: tables, indexes and triggers only, no table is rewritten. A release without this migration never reads
-- them, and JMAP keeps its revision states (and `cannotCalculateChanges`) until it is applied.
CREATE TABLE `mail_changes` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`mailbox_id` text NOT NULL,
	`type` text NOT NULL,
	`object_id` text NOT NULL,
	`thread_id` text,
	`change` text NOT NULL,
	`private_to` text,
	`created_at` integer NOT NULL
);

CREATE INDEX `mail_changes_mailbox_seq_idx` ON `mail_changes` (`mailbox_id`, `seq`);

-- Folder, mailbox and sharing rows, which Mailbox/changes reads apart from the far more numerous email rows.
CREATE INDEX `mail_changes_structure_idx` ON `mail_changes` (`mailbox_id`, `seq`) WHERE `type` <> 'email';

-- A thread's rows in order, which Thread/changes reads to tell which messages a thread held at the end of a page.
CREATE INDEX `mail_changes_thread_seq_idx` ON `mail_changes` (`thread_id`, `seq`) WHERE `type` = 'email';

-- `secret` keys the MAC on every state (src/lib/jmap/changes-utils.ts) when the install has no server secret of its
-- own, so a client cannot make up a state; it never leaves the database.
CREATE TABLE `mail_change_state` (
	`id` integer PRIMARY KEY NOT NULL CHECK (`id` = 1),
	`epoch` text NOT NULL,
	`secret` text NOT NULL
);

INSERT INTO `mail_change_state` (`id`, `epoch`, `secret`) VALUES (1, lower(hex(randomblob(8))), lower(hex(randomblob(32))));

CREATE TABLE `mail_change_floors` (
	`mailbox_id` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL
);

-- Email rows carry the thread key (`coalesce(thread_id, id)`) and, for a draft or a template, its author in
-- `private_to`: those are private, so only their author reads their rows. Screener mail is not part of JMAP until it
-- is approved, so it writes no rows. An email's place is its mailbox, id, thread key and who reads it (`private_to`):
-- when an update changes it, the old place logs `destroyed` and the new one `created`, so every row says on its own
-- whether the email entered or left that mailbox and thread, and a reader of both places sees an update. An update is
-- logged only for the columns an Email object is built from; spam analysis, snoozing, `trashed_at` and the connected
-- account are not part of it. Only a write that changes one of those columns logs: UPDATE OF fires for every column
-- a statement sets, changed or not, and opening mail that is already read must not move every client's state.
CREATE TRIGGER `mail_changes_messages_ai` AFTER INSERT ON `messages`
WHEN NEW.mailbox_id IS NOT NULL AND NEW.status IS NOT 'screening' BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, thread_id, change, private_to, created_at)
	VALUES (NEW.mailbox_id, 'email', NEW.id, coalesce(NEW.thread_id, NEW.id), 'created',
		CASE WHEN NEW.status IN ('draft', 'template') THEN NEW.user_id END, CAST(strftime('%s', 'now') AS integer));
END;

CREATE TRIGGER `mail_changes_messages_au` AFTER UPDATE OF `id`, `user_id`, `mailbox_id`, `direction`,
	`provider_message_id`, `folder_id`, `from_addr`, `to_addr`, `cc_addr`, `bcc_addr`, `subject`, `snippet`, `text_body`,
	`html_body`, `raw_r2_key`, `status`, `read`, `starred`, `thread_id`, `in_reply_to`, `references_header`, `created_at`,
	`html_body_key`, `body_size` ON `messages`
WHEN OLD.`id` IS NOT NEW.`id` OR OLD.`user_id` IS NOT NEW.`user_id` OR
	OLD.`mailbox_id` IS NOT NEW.`mailbox_id` OR OLD.`direction` IS NOT NEW.`direction` OR
	OLD.`provider_message_id` IS NOT NEW.`provider_message_id` OR OLD.`folder_id` IS NOT NEW.`folder_id` OR
	OLD.`from_addr` IS NOT NEW.`from_addr` OR OLD.`to_addr` IS NOT NEW.`to_addr` OR
	OLD.`cc_addr` IS NOT NEW.`cc_addr` OR OLD.`bcc_addr` IS NOT NEW.`bcc_addr` OR
	OLD.`subject` IS NOT NEW.`subject` OR OLD.`snippet` IS NOT NEW.`snippet` OR
	OLD.`text_body` IS NOT NEW.`text_body` OR OLD.`html_body` IS NOT NEW.`html_body` OR
	OLD.`raw_r2_key` IS NOT NEW.`raw_r2_key` OR OLD.`status` IS NOT NEW.`status` OR
	OLD.`read` IS NOT NEW.`read` OR OLD.`starred` IS NOT NEW.`starred` OR
	OLD.`thread_id` IS NOT NEW.`thread_id` OR OLD.`in_reply_to` IS NOT NEW.`in_reply_to` OR
	OLD.`references_header` IS NOT NEW.`references_header` OR OLD.`created_at` IS NOT NEW.`created_at` OR
	OLD.`html_body_key` IS NOT NEW.`html_body_key` OR OLD.`body_size` IS NOT NEW.`body_size` BEGIN
	-- It left its old place: readers of that place learn it is gone from there.
	INSERT INTO mail_changes (mailbox_id, type, object_id, thread_id, change, private_to, created_at)
	SELECT OLD.mailbox_id, 'email', OLD.id, coalesce(OLD.thread_id, OLD.id), 'destroyed',
		CASE WHEN OLD.status IN ('draft', 'template') THEN OLD.user_id END, CAST(strftime('%s', 'now') AS integer)
	WHERE OLD.mailbox_id IS NOT NULL AND OLD.status IS NOT 'screening'
		AND (OLD.mailbox_id IS NOT NEW.mailbox_id OR OLD.id IS NOT NEW.id
			OR coalesce(OLD.thread_id, OLD.id) IS NOT coalesce(NEW.thread_id, NEW.id)
			OR (CASE WHEN OLD.status IN ('draft', 'template') THEN OLD.user_id END)
				IS NOT (CASE WHEN NEW.status IN ('draft', 'template') THEN NEW.user_id END)
			OR (OLD.status IS 'screening') IS NOT (NEW.status IS 'screening'));
	INSERT INTO mail_changes (mailbox_id, type, object_id, thread_id, change, private_to, created_at)
	SELECT NEW.mailbox_id, 'email', NEW.id, coalesce(NEW.thread_id, NEW.id),
		CASE WHEN (OLD.mailbox_id IS NOT NEW.mailbox_id OR OLD.id IS NOT NEW.id
			OR coalesce(OLD.thread_id, OLD.id) IS NOT coalesce(NEW.thread_id, NEW.id)
			OR (CASE WHEN OLD.status IN ('draft', 'template') THEN OLD.user_id END)
				IS NOT (CASE WHEN NEW.status IN ('draft', 'template') THEN NEW.user_id END)
			OR (OLD.status IS 'screening') IS NOT (NEW.status IS 'screening')) THEN 'created' ELSE 'updated' END,
		CASE WHEN NEW.status IN ('draft', 'template') THEN NEW.user_id END, CAST(strftime('%s', 'now') AS integer)
	WHERE NEW.mailbox_id IS NOT NULL AND NEW.status IS NOT 'screening';
END;

CREATE TRIGGER `mail_changes_messages_ad` AFTER DELETE ON `messages`
WHEN OLD.mailbox_id IS NOT NULL AND OLD.status IS NOT 'screening' BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, thread_id, change, private_to, created_at)
	VALUES (OLD.mailbox_id, 'email', OLD.id, coalesce(OLD.thread_id, OLD.id), 'destroyed',
		CASE WHEN OLD.status IN ('draft', 'template') THEN OLD.user_id END, CAST(strftime('%s', 'now') AS integer));
END;

-- An attachment stored after its message (delivery writes the row first) or added to or removed from a draft changes
-- the Email object. A cascade from a deleted message finds no message any more and logs nothing.
CREATE TRIGGER `mail_changes_message_attachments_ai` AFTER INSERT ON `message_attachments` BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, thread_id, change, private_to, created_at)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated',
		CASE WHEN m.status IN ('draft', 'template') THEN m.user_id END, CAST(strftime('%s', 'now') AS integer)
	FROM messages m WHERE m.id = NEW.message_id AND m.mailbox_id IS NOT NULL AND m.status IS NOT 'screening';
END;

CREATE TRIGGER `mail_changes_message_attachments_ad` AFTER DELETE ON `message_attachments` BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, thread_id, change, private_to, created_at)
	SELECT m.mailbox_id, 'email', m.id, coalesce(m.thread_id, m.id), 'updated',
		CASE WHEN m.status IN ('draft', 'template') THEN m.user_id END, CAST(strftime('%s', 'now') AS integer)
	FROM messages m WHERE m.id = OLD.message_id AND m.mailbox_id IS NOT NULL AND m.status IS NOT 'screening';
END;

CREATE TRIGGER `mail_changes_folders_ai` AFTER INSERT ON `folders` BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, change, created_at)
	VALUES (NEW.mailbox_id, 'folder', NEW.id, 'created', CAST(strftime('%s', 'now') AS integer));
END;

CREATE TRIGGER `mail_changes_folders_au` AFTER UPDATE ON `folders` BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, change, created_at)
	SELECT OLD.mailbox_id, 'folder', OLD.id, 'destroyed', CAST(strftime('%s', 'now') AS integer)
	WHERE OLD.mailbox_id IS NOT NEW.mailbox_id OR OLD.id IS NOT NEW.id;
	INSERT INTO mail_changes (mailbox_id, type, object_id, change, created_at)
	VALUES (NEW.mailbox_id, 'folder', NEW.id,
		CASE WHEN OLD.mailbox_id IS NEW.mailbox_id AND OLD.id IS NEW.id THEN 'updated' ELSE 'created' END,
		CAST(strftime('%s', 'now') AS integer));
END;

CREATE TRIGGER `mail_changes_folders_ad` AFTER DELETE ON `folders` BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, change, created_at)
	VALUES (OLD.mailbox_id, 'folder', OLD.id, 'destroyed', CAST(strftime('%s', 'now') AS integer));
END;

CREATE TRIGGER `mail_changes_mailboxes_ai` AFTER INSERT ON `mailboxes` BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, change, created_at)
	VALUES (NEW.id, 'mailbox', NEW.id, 'created', CAST(strftime('%s', 'now') AS integer));
END;

CREATE TRIGGER `mail_changes_mailboxes_au` AFTER UPDATE ON `mailboxes` BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, change, created_at)
	VALUES (NEW.id, 'mailbox', NEW.id, 'updated', CAST(strftime('%s', 'now') AS integer));
END;

CREATE TRIGGER `mail_changes_mailboxes_ad` AFTER DELETE ON `mailboxes` BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, change, created_at)
	VALUES (OLD.id, 'mailbox', OLD.id, 'destroyed', CAST(strftime('%s', 'now') AS integer));
END;

-- Sharing: the object is the user given, changed or refused access; `created` is a grant, which a state from before it
-- cannot continue across (src/lib/jmap/changes.ts). A change of who can read a mailbox also changes
-- the readers' states (their mailbox list is part of it, src/lib/jmap/changes.ts); a change of permission is reported
-- by Mailbox/changes as the mailbox's rights.
CREATE TRIGGER `mail_changes_mailbox_access_ai` AFTER INSERT ON `mailbox_access` BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, change, created_at)
	VALUES (NEW.mailbox_id, 'access', NEW.user_id, 'created', CAST(strftime('%s', 'now') AS integer));
END;

CREATE TRIGGER `mail_changes_mailbox_access_au` AFTER UPDATE ON `mailbox_access` BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, change, created_at)
	SELECT OLD.mailbox_id, 'access', OLD.user_id, 'destroyed', CAST(strftime('%s', 'now') AS integer)
	WHERE OLD.mailbox_id IS NOT NEW.mailbox_id OR OLD.user_id IS NOT NEW.user_id;
	INSERT INTO mail_changes (mailbox_id, type, object_id, change, created_at)
	VALUES (NEW.mailbox_id, 'access', NEW.user_id,
		CASE WHEN OLD.mailbox_id IS NEW.mailbox_id AND OLD.user_id IS NEW.user_id THEN 'updated' ELSE 'created' END,
		CAST(strftime('%s', 'now') AS integer));
END;

CREATE TRIGGER `mail_changes_mailbox_access_ad` AFTER DELETE ON `mailbox_access` BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, change, created_at)
	VALUES (OLD.mailbox_id, 'access', OLD.user_id, 'destroyed', CAST(strftime('%s', 'now') AS integer));
END;
