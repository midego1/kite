-- Admin → General: "Default inbox design for new accounts" (classic or glass). NULL means no admin ever chose one,
-- and a new account gets the shipped default. It is read only when an account is created, so existing accounts and
-- anyone's own choice are never changed. Additive: a release without this migration creates accounts as before.
ALTER TABLE `app_settings` ADD `default_inbox_design` text;
