-- The display-name check of `kite:authWarning` (findSpoofedSenderContacts in src/lib/contacts/spoofed-sender.ts)
-- reads, for a page of mail, only the trusted contacts its senders' names and addresses can match:
-- * `contacts.name_key`: a display name holding anything but printable ASCII, normalised in code as
--   normalizeDisplayName does (NFKC and Unicode case folding, which SQLite cannot). The check writes it the first time
--   it reads such a contact (src/lib/agent/auto-read/trusted-contacts.ts), and only while the display name is still
--   the one it was worked out from. Not mapped in Drizzle; a restore clears it.
-- * A trigger clears the key whenever the display name changes, so a stale key never hides a renamed contact.
-- * Partial indexes on the trusted contacts: by key, those whose irregular name has no key yet (read in full until
--   keyed), and by address as the web reader compares it, lower(trim(email)).
-- Additive: one nullable column, a trigger and three indexes. Rolling back leaves them in place: the release before
-- never reads or writes the key, and the trigger still clears it when that release renames a contact.
ALTER TABLE `contacts` ADD `name_key` text;

CREATE INDEX IF NOT EXISTS `contacts_trusted_keyed_name_idx` ON `contacts` (`user_id`, `name_key`)
	WHERE name_key IS NOT NULL AND display_name IS NOT NULL AND source <> 'inbound';

CREATE INDEX IF NOT EXISTS `contacts_trusted_unkeyed_name_idx` ON `contacts` (`user_id`)
	WHERE name_key IS NULL AND display_name IS NOT NULL AND source <> 'inbound' AND display_name GLOB '*[^ -~]*';

CREATE INDEX IF NOT EXISTS `contacts_trusted_email_idx` ON `contacts` (`user_id`, lower(trim(email)))
	WHERE source <> 'inbound';

CREATE TRIGGER IF NOT EXISTS `contacts_name_key_reset` AFTER UPDATE OF `display_name` ON `contacts`
WHEN NEW.name_key IS NOT NULL AND NEW.display_name IS NOT OLD.display_name BEGIN
	UPDATE contacts SET name_key = NULL WHERE id = NEW.id;
END;
