-- Domains: an on/off switch. NULL means the domain is on; a time says since when it is off. An off domain keeps its
-- mailboxes, rules, DNS and providers, and neither sends nor receives. Additive: a release without this migration
-- treats every domain as on.
ALTER TABLE `domains` ADD `disabled_at` integer;
