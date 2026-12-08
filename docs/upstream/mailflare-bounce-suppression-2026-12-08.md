# Upstream Mailflare bounce and complaint suppression — 2026-12-08

Kite is a fork of [hieunc229/mailflare](https://github.com/hieunc229/mailflare) (AGPL-3.0). This record covers the
suppression list chosen from the upstream triage of this round (see
[`mailflare-security-2026-12-08.md`](mailflare-security-2026-12-08.md) for the sync point). The idea is ported in
Kite's own code; nothing is copied, and no upstream UI is taken. Attribution is in `NOTICE`.

## Taken

**Upstream:** `44d7a143` (#376, by bobmcdonald0) and the DSN rule of `af623490` (GHSA-rg7w, by Hieu Nguyen).

Hard bounces and spam complaints that come back as mail put the address on a list; sending to a listed address is
refused unless the sender confirms. As upstream, a delivery status notification counts only when its original
Message-ID is a message sent from that mailbox in the last 30 days, only for addresses that message was sent to
(To, Cc or Bcc), at most 50 per report, and a complaint is never weakened back to a bounce.

Code: `src/lib/email/suppression-utils.ts` (parsing and rules, pure), `src/lib/email/suppression.ts` (storage, the
send check), the hooks in `src/lib/email/inbound-deliver.ts`, `send.ts` and `auto-reply.ts`, `/api/suppressions`,
the composer's chip warning and confirmation, and **Settings → Bounced addresses**. Migration 0116.

Tests: `tests/suppression.test.mjs` (parsing, the 30-day and recipient rules, spam and DMARC exclusions, the per-user
list, the confirmation, refusal at delivery of a scheduled send, auto-replies, before the migration) and
`e2e/116-bounced-addresses.spec.ts` (a real DSN delivered, the 409, the composer warning and confirmation, removal).

## Different from upstream

- **Per user, not per sending domain.** The list belongs to the Kite user whose message bounced, so one user's
  bounces never change what another user of the same domain may send.
- **Returned mail only.** Upstream also reads Resend and SES event webhooks and lets an admin add entries. Kite
  reads only mail that arrives in a mailbox (RFC 3464 DSNs and RFC 5965 abuse reports) and has no admin page; the
  webhook feeds may follow later.
- **Always on, and a confirmation instead of a block.** Upstream ships with `suppression_mode` off and then refuses
  with 422. Kite has no switch; a listed address warns in the composer and the server answers 409
  `SUPPRESSED_RECIPIENT` until the sender confirms with `confirmedSuppressed`. Scheduled, undo-delayed and retried
  sends are checked again when they are delivered.
- **The DSN rule.** Upstream (`af623490`) confirms an entry from a DSN only when the report passes DMARC, because a
  co-recipient knows the Message-ID and the other recipients and could forge one. Kite ignores a report that fails
  DMARC or is judged spam, but also counts one without a DMARC result, because many receiving servers send DSNs
  from a host name without a DMARC record. A forged report can then add an address, but the effect is a one-time
  confirmation the sender can dismiss and an entry they can remove in Settings, never a block.

## Not taken

- The `suppression_mode` setting, the Resend events webhook and SES feedback setup, and the admin suppression page.
