# Upstream Mailflare bug and speed port — 2026-12-08

Kite is a fork of [hieunc229/mailflare](https://github.com/hieunc229/mailflare) (AGPL-3.0). This round reads the
same upstream range as the security port of the same day (`mailflare-security-2026-12-08.md`), from `d4dc8337`
(#262, 2026-11-06) up to `867a88a3` (2026-12-07), and records the bug and speed fixes Kite took. Upstream features
and UI are not taken: Kite is staying smaller.

Each fix ports the idea in Kite's own code, with a test that fails without it. Attribution is in `NOTICE`.

## Taken

### 1. The relay sends its header map as ASCII

**Upstream:** `b33fc54` (#406).

The relay Worker (`deploy/cloudflare-email-relay/src/index.ts`) now writes the `X-Kite-Headers` map with every
character outside ASCII as a `\uXXXX` escape (`asciiJson`). A request header carries bytes, so a header value in
another script did not reach the server as the string the relay signed. The escaped JSON parses back to the same
map, and the signature covers exactly what is sent. The server needs no change; operators redeploy the relay.

Test: `deploy/cloudflare-email-relay/tests/relay.test.mjs` ("non-ASCII header values are sent as ASCII JSON …").

### 2. Query planner statistics are refreshed daily

**Upstream:** `12f7e9d` (part of #553).

`refreshPlannerStatistics` (`src/lib/maintenance/planner-statistics.ts`) runs after the daily pruning, from the
`0 2 * * *` cron in `worker.ts` and from `server/runtime/scheduler.ts`. Without `sqlite_stat1` the planner takes the
first `mailbox_id` index for the stored-raw lookup (`mailbox_id = ? AND raw_r2_key = ?`, `inbound-deliver.ts`) and
walks the mailbox; with statistics it uses `messages_raw_r2_key_idx`. Kite's threading lookup already used
`messages_thread_idx`. On D1 it runs the plain `PRAGMA optimize`, the only form D1 documents (upstream uses
`0x10002`); a fresh `wrangler d1 execute --local` process that never queried the table writes `sqlite_stat1` with it,
the same as with the mask. The Node runtime's own SQLite keeps `PRAGMA optimize=0x10002`, so a scheduler run that has
not queried `messages` yet still analyses it. A database that refuses it logs `database.planner_statistics_failed`
and the job carries on. The folder page and the counts query keep their plans (`messages_inbox_page_idx`, the
covering `messages_counts_idx`) once statistics exist, and the test pins both.

Test: `tests/planner-statistics.test.mjs`.

### 3. Resend's own receiving MX host

**Upstream:** `48ed51c` (#323).

Resend now names `receive-<region>.forge.rmta.net` (record label `Receiving`) as the domain's receiving MX.
`isResendReceivingRecord` and `isResendInboundMx` (`src/lib/domains/receiving-dns.ts`) recognise it next to the
SES-shaped `inbound-smtp.*.amazonaws.com`, in receiving setup, its status view and clean-up
(`resend-receiving.ts`). Kite also uses the same split to keep the receiving MX out of the sending records
(`resend-domain.ts`), which the sending setup would otherwise publish and list; upstream has no such list. SES's
own clean-up still matches only the SES host.

Test: `tests/manual-dns-checks.test.mjs` ("Resend's own receiving host counts as its inbound MX").

### 4. mboxrd quoting on export and import

**Upstream:** `1d3b80a` (#324), `18570d6` (#346).

The export quotes every body line that starts with `From ` after any number of `>`, the first line included
(`quoteMboxBody`, `src/lib/export/mbox-quote-utils.ts`), and the importer drops exactly one `>` from each such line
(`src/lib/import/mbox.ts`). Before, a first body line `From …` split the message, and a quoted `>From` lost its `>`
on re-import. A file from a tool that uses the older mboxo quoting reads as before, except that a `>>From` line
loses one `>`: mboxrd writers mean exactly that by it, and mboxo leaves such lines ambiguous anyway.

Test: `tests/mbox-quoting.test.mjs`.

### 5. Self-hosted request headers up to 64 KiB

**Upstream:** `47eb90a` (#405).

`server/index.ts` passes `maxHeaderSize` to `createServer` from `resolveMaxHeaderSize`
(`server/runtime/http-limits-utils.ts`): 64 KiB by default, `MAX_HTTP_HEADER_SIZE` in bytes overrides it (at least
16 KiB, Node's own default). The relay's header map of a Gmail message with Cloudflare's ARC headers passed 16 KiB,
Node answered 431 before any route ran, and Email Routing deferred the mail. Documented in `docs/self-hosting.md`.

Test: `tests/node-http-header-size.test.mjs`.

### 6. JMAP `Email/get` reads by primary key

**Upstream:** `f26f53d` (#553), the query change only.

`loadMessages` (`src/lib/jmap/emails.ts`) selects by `id` alone and applies the JMAP scope to the rows it gets back
(`inJmapEmailScope`, `src/lib/jmap/email-scope-utils.ts`): the reachable mailboxes, no Screener mail, no other
user's draft, exactly as the SQL condition of `scope()`. With the scope in the WHERE clause SQLite could choose a
`mailbox_id` index and read the whole mailbox to return a few ids. Bodies are read only for the rows in scope.

Test: `tests/jmap-email-get-by-id.test.mjs` (Email/get returns what Email/query lists for three kinds of key, and
neither lookup filters on mailbox, status or user).

## Not taken

- **State-keyed JMAP answer cache** (`6bced1c`, the cache part of `f26f53d`, and #556's table for it). It adds a
  per-isolate cache and, in #556, a migration; the primary-key lookup and the planner statistics remove the
  whole-mailbox reads it was working around.
- **Email/query tie-break direction** (`65f88c8`). Upstream ordered ties by `id` ascending against indexes that end
  in `id DESC`; Kite's `Email/query` has no `id` tie-break, so the double sort does not happen.
- **Auto-update cron skipping `sqlite_master`** (part of `f26f53d`). Kite applies migrations automatically only with
  `AUTO_APPLY_MIGRATIONS=1`, once per isolate.
