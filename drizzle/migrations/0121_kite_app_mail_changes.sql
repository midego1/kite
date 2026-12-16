-- The Kite capability in JMAP (B5 of the macOS plan, docs/macos-app/PLAN.md §2.6): what `urn:kite:app` adds to an
-- Email or a Mailbox is logged in the mail change log of 0120, so Email/changes and Mailbox/changes report it.
-- * Snoozing and the stored sender signals (`kite:snoozedUntil`, `kite:authWarning`) join the columns whose update logs
--   an email: the message triggers are dropped and created again with `snoozed_until` and `spam_signals` in the list.
-- * Mail held in the Screener now writes rows too, but under its own key, `<mailbox id>~held`, which only a request that
--   names `urn:kite:app` reads (src/lib/jmap/changes.ts). A client without it reads exactly the rows it read before,
--   and its state does not move for held mail. Approving moves the email from the held key to the mailbox: `destroyed`
--   there, `created` here, as every other change of place.
-- * A note added to or removed from a conversation, or moved to another conversation key, logs an update of every email
--   it counts for (`kite:noteCount`, the rule of `conversationCondition` in src/lib/notes/service.ts).
-- * A mailbox colour chosen or cleared in the account's layout logs an update of that mailbox, private to the user
--   whose colour it is (`kite:color`).
-- * Two partial indexes on the trusted contacts (`kite:authWarning`'s display-name check, findSpoofedSenderContacts in
--   src/lib/contacts/spoofed-sender.ts): one on the name key of display names in plain printable ASCII, one listing the
--   contacts whose display name holds anything else, so a page of mail reads only the contacts its senders' names can
--   match, never every named contact.
-- Additive: triggers and two indexes, no table or column. Rolling back to the release before leaves them in place:
-- that release ignores the indexes, never reads rows under a held key and reads a colour row as a mailbox update. Its
-- pruning, though, deletes every floor whose key is not a mailbox id, which includes each `<mailbox id>~held` floor;
-- after rolling forward again, an app's state from before such a prune may miss held-mail changes pruned meanwhile
-- instead of being refused (docs/runbooks/recovery.md#rolling-back-the-kite-capability-in-jmap).
DROP TRIGGER IF EXISTS `mail_changes_messages_ai`;
DROP TRIGGER IF EXISTS `mail_changes_messages_au`;
DROP TRIGGER IF EXISTS `mail_changes_messages_ad`;
DROP TRIGGER IF EXISTS `mail_changes_message_attachments_ai`;
DROP TRIGGER IF EXISTS `mail_changes_message_attachments_ad`;

CREATE TRIGGER `mail_changes_messages_ai` AFTER INSERT ON `messages`
WHEN NEW.mailbox_id IS NOT NULL BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, thread_id, change, private_to, created_at)
	VALUES (CASE WHEN NEW.status IS 'screening' THEN NEW.mailbox_id || '~held' ELSE NEW.mailbox_id END, 'email', NEW.id,
		coalesce(NEW.thread_id, NEW.id), 'created', CASE WHEN NEW.status IN ('draft', 'template') THEN NEW.user_id END,
		CAST(strftime('%s', 'now') AS integer));
END;

CREATE TRIGGER `mail_changes_messages_au` AFTER UPDATE OF `id`, `user_id`, `mailbox_id`, `direction`,
	`provider_message_id`, `folder_id`, `from_addr`, `to_addr`, `cc_addr`, `bcc_addr`, `subject`, `snippet`, `text_body`,
	`html_body`, `raw_r2_key`, `status`, `read`, `starred`, `thread_id`, `in_reply_to`, `references_header`, `created_at`,
	`html_body_key`, `body_size`, `snoozed_until`, `spam_signals` ON `messages`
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
	OLD.`html_body_key` IS NOT NEW.`html_body_key` OR OLD.`body_size` IS NOT NEW.`body_size` OR
	OLD.`snoozed_until` IS NOT NEW.`snoozed_until` OR OLD.`spam_signals` IS NOT NEW.`spam_signals` BEGIN
	-- It left its old place (key, id, thread key or who reads it): readers of that place learn it is gone from there.
	INSERT INTO mail_changes (mailbox_id, type, object_id, thread_id, change, private_to, created_at)
	SELECT CASE WHEN OLD.status IS 'screening' THEN OLD.mailbox_id || '~held' ELSE OLD.mailbox_id END, 'email', OLD.id,
		coalesce(OLD.thread_id, OLD.id), 'destroyed', CASE WHEN OLD.status IN ('draft', 'template') THEN OLD.user_id END,
		CAST(strftime('%s', 'now') AS integer)
	WHERE OLD.mailbox_id IS NOT NULL
		AND (OLD.mailbox_id IS NOT NEW.mailbox_id OR OLD.id IS NOT NEW.id
			OR coalesce(OLD.thread_id, OLD.id) IS NOT coalesce(NEW.thread_id, NEW.id)
			OR (CASE WHEN OLD.status IN ('draft', 'template') THEN OLD.user_id END)
				IS NOT (CASE WHEN NEW.status IN ('draft', 'template') THEN NEW.user_id END)
			OR (OLD.status IS 'screening') IS NOT (NEW.status IS 'screening'));
	INSERT INTO mail_changes (mailbox_id, type, object_id, thread_id, change, private_to, created_at)
	SELECT CASE WHEN NEW.status IS 'screening' THEN NEW.mailbox_id || '~held' ELSE NEW.mailbox_id END, 'email', NEW.id,
		coalesce(NEW.thread_id, NEW.id),
		CASE WHEN (OLD.mailbox_id IS NOT NEW.mailbox_id OR OLD.id IS NOT NEW.id
			OR coalesce(OLD.thread_id, OLD.id) IS NOT coalesce(NEW.thread_id, NEW.id)
			OR (CASE WHEN OLD.status IN ('draft', 'template') THEN OLD.user_id END)
				IS NOT (CASE WHEN NEW.status IN ('draft', 'template') THEN NEW.user_id END)
			OR (OLD.status IS 'screening') IS NOT (NEW.status IS 'screening')) THEN 'created' ELSE 'updated' END,
		CASE WHEN NEW.status IN ('draft', 'template') THEN NEW.user_id END, CAST(strftime('%s', 'now') AS integer)
	WHERE NEW.mailbox_id IS NOT NULL;
END;

CREATE TRIGGER `mail_changes_messages_ad` AFTER DELETE ON `messages`
WHEN OLD.mailbox_id IS NOT NULL BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, thread_id, change, private_to, created_at)
	VALUES (CASE WHEN OLD.status IS 'screening' THEN OLD.mailbox_id || '~held' ELSE OLD.mailbox_id END, 'email', OLD.id,
		coalesce(OLD.thread_id, OLD.id), 'destroyed', CASE WHEN OLD.status IN ('draft', 'template') THEN OLD.user_id END,
		CAST(strftime('%s', 'now') AS integer));
END;

-- An attachment changes the Email object, and its risk (`kite:attachmentRisk`). A cascade from a deleted message finds
-- no message any more and logs nothing.
CREATE TRIGGER `mail_changes_message_attachments_ai` AFTER INSERT ON `message_attachments` BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, thread_id, change, private_to, created_at)
	SELECT CASE WHEN m.status IS 'screening' THEN m.mailbox_id || '~held' ELSE m.mailbox_id END, 'email', m.id,
		coalesce(m.thread_id, m.id), 'updated', CASE WHEN m.status IN ('draft', 'template') THEN m.user_id END,
		CAST(strftime('%s', 'now') AS integer)
	FROM messages m WHERE m.id = NEW.message_id AND m.mailbox_id IS NOT NULL;
END;

CREATE TRIGGER `mail_changes_message_attachments_ad` AFTER DELETE ON `message_attachments` BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, thread_id, change, private_to, created_at)
	SELECT CASE WHEN m.status IS 'screening' THEN m.mailbox_id || '~held' ELSE m.mailbox_id END, 'email', m.id,
		coalesce(m.thread_id, m.id), 'updated', CASE WHEN m.status IN ('draft', 'template') THEN m.user_id END,
		CAST(strftime('%s', 'now') AS integer)
	FROM messages m WHERE m.id = OLD.message_id AND m.mailbox_id IS NOT NULL;
END;

-- A note counts for every email of its mailbox whose conversation key is the note's key, or is the thread of the email
-- the note's key names (a note still keyed by the id of an email whose send stamped a thread on it). Editing a note's
-- text changes no count and logs nothing.
CREATE TRIGGER `mail_changes_conversation_notes_ai` AFTER INSERT ON `conversation_notes` BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, thread_id, change, private_to, created_at)
	SELECT CASE WHEN m.status IS 'screening' THEN m.mailbox_id || '~held' ELSE m.mailbox_id END, 'email', m.id,
		coalesce(m.thread_id, m.id), 'updated', CASE WHEN m.status IN ('draft', 'template') THEN m.user_id END,
		CAST(strftime('%s', 'now') AS integer)
	FROM messages m WHERE m.mailbox_id = NEW.mailbox_id AND coalesce(m.thread_id, m.id) IN (NEW.thread_key,
		(SELECT k.thread_id FROM messages k WHERE k.id = NEW.thread_key AND k.mailbox_id = NEW.mailbox_id));
END;

CREATE TRIGGER `mail_changes_conversation_notes_au` AFTER UPDATE OF `thread_key`, `mailbox_id` ON `conversation_notes`
WHEN OLD.thread_key IS NOT NEW.thread_key OR OLD.mailbox_id IS NOT NEW.mailbox_id BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, thread_id, change, private_to, created_at)
	SELECT CASE WHEN m.status IS 'screening' THEN m.mailbox_id || '~held' ELSE m.mailbox_id END, 'email', m.id,
		coalesce(m.thread_id, m.id), 'updated', CASE WHEN m.status IN ('draft', 'template') THEN m.user_id END,
		CAST(strftime('%s', 'now') AS integer)
	FROM messages m WHERE m.id IN (
		SELECT o.id FROM messages o WHERE o.mailbox_id = OLD.mailbox_id AND coalesce(o.thread_id, o.id) IN (OLD.thread_key,
			(SELECT k.thread_id FROM messages k WHERE k.id = OLD.thread_key AND k.mailbox_id = OLD.mailbox_id))
		UNION
		SELECT n.id FROM messages n WHERE n.mailbox_id = NEW.mailbox_id AND coalesce(n.thread_id, n.id) IN (NEW.thread_key,
			(SELECT k.thread_id FROM messages k WHERE k.id = NEW.thread_key AND k.mailbox_id = NEW.mailbox_id)));
END;

CREATE TRIGGER `mail_changes_conversation_notes_ad` AFTER DELETE ON `conversation_notes` BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, thread_id, change, private_to, created_at)
	SELECT CASE WHEN m.status IS 'screening' THEN m.mailbox_id || '~held' ELSE m.mailbox_id END, 'email', m.id,
		coalesce(m.thread_id, m.id), 'updated', CASE WHEN m.status IN ('draft', 'template') THEN m.user_id END,
		CAST(strftime('%s', 'now') AS integer)
	FROM messages m WHERE m.mailbox_id = OLD.mailbox_id AND coalesce(m.thread_id, m.id) IN (OLD.thread_key,
		(SELECT k.thread_id FROM messages k WHERE k.id = OLD.thread_key AND k.mailbox_id = OLD.mailbox_id));
END;

-- The colour a user chose for a mailbox is part of the account's layout (`labelColors.mailboxes`, mailbox id to a
-- colour). Every mailbox whose entry was added, changed or removed logs an update only that user reads. A layout that
-- is not valid JSON reads as empty, so a save never fails here.
CREATE TRIGGER `mail_changes_user_preferences_ai` AFTER INSERT ON `user_preferences` BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, change, private_to, created_at)
	SELECT m.id, 'mailbox', m.id, 'updated', NEW.user_id, CAST(strftime('%s', 'now') AS integer)
	FROM mailboxes m WHERE m.id IN (SELECT key FROM json_each(
		CASE WHEN json_valid(NEW.layout) THEN NEW.layout ELSE '{}' END, '$.labelColors.mailboxes'));
END;

CREATE TRIGGER `mail_changes_user_preferences_au` AFTER UPDATE OF `layout` ON `user_preferences` BEGIN
	INSERT INTO mail_changes (mailbox_id, type, object_id, change, private_to, created_at)
	SELECT m.id, 'mailbox', m.id, 'updated', NEW.user_id, CAST(strftime('%s', 'now') AS integer)
	FROM mailboxes m WHERE m.id IN (
		SELECT key FROM (
			SELECT key, value FROM json_each(CASE WHEN json_valid(NEW.layout) THEN NEW.layout ELSE '{}' END,
				'$.labelColors.mailboxes')
			EXCEPT SELECT key, value FROM json_each(CASE WHEN json_valid(OLD.layout) THEN OLD.layout ELSE '{}' END,
				'$.labelColors.mailboxes'))
		UNION
		SELECT key FROM (
			SELECT key, value FROM json_each(CASE WHEN json_valid(OLD.layout) THEN OLD.layout ELSE '{}' END,
				'$.labelColors.mailboxes')
			EXCEPT SELECT key, value FROM json_each(CASE WHEN json_valid(NEW.layout) THEN NEW.layout ELSE '{}' END,
				'$.labelColors.mailboxes')));
END;

CREATE INDEX IF NOT EXISTS `contacts_trusted_name_key_idx` ON `contacts` (`user_id`,
	lower(replace(replace(replace(replace(display_name, ' ', ''), '"', ''), '''', ''), '`', '')))
	WHERE display_name IS NOT NULL AND source <> 'inbound';

CREATE INDEX IF NOT EXISTS `contacts_trusted_irregular_name_idx` ON `contacts` (`user_id`)
	WHERE display_name IS NOT NULL AND source <> 'inbound' AND display_name GLOB '*[^ -~]*';
