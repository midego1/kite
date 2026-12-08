# Upstream Mailflare feature ports — 2026-12-08

Kite is a fork of [hieunc229/mailflare](https://github.com/hieunc229/mailflare) (AGPL-3.0). This record covers the
few upstream features from the range of the same day's security and bug-fix ports (`mailflare-security-2026-12-08.md`,
`mailflare-bugfixes-2026-12-08.md`, upstream `d4dc8337` to `867a88a3`) that Kite chose to adapt, each in its own pull
request and without upstream's UI. Each one is built in Kite's own code, with a test that fails without it.
Attribution is in `NOTICE`.

## Taken

### 1. Plus-addressing

**Upstream:** `d62a8953` (#416).

Mail to `name+tag@domain` is delivered to `name@domain`'s mailbox. Kite's routing already folded a `+tag` (and dots)
when it looked a recipient up (`normalizeRecipientLocalPart`, `src/lib/email/recipient-address.ts`), and the Worker's
catch-all hands every address to Kite, so delivery itself needed no change. Two things did:

- Like upstream, no new mailbox, alias or account name may contain `+` (`PLUS_TAG_MESSAGE` in
  `src/lib/validators.ts`, on every schema that creates one, including the setup page and the API). Such a name could
  never be told apart from a tagged address; names created earlier keep working. The mailbox and alias routes answer
  with that sentence instead of a generic error.
- Kite's own addition: the tag was lost whenever the message's To and Cc fields did not name the tagged address (a
  Bcc, a mailing list). Intake now puts a `Delivered-To:` trace field (RFC 9228) naming the envelope recipient in front
  of the stored message when that recipient is tagged (`withDeliveredTo`, `src/lib/email/delivered-to-utils.ts`,
  called by `storeRawToR2` for the Worker and by `intakeIncomingMail` for the relay, SMTP and provider paths), so
  **Show original** shows it. The To field is stored as the sender wrote it; untagged mail is stored byte for byte as
  it came.

There is no UI: a mailbox rule on the recipient is how mail to a tag is filed.

Tests: `tests/plus-addressing.test.mjs`, `tests/account-alias-selection.test.mjs`, `e2e/115-plus-addressing.spec.ts`,
`e2e/20-access-control.spec.ts`.
