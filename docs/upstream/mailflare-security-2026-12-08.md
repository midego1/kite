# Upstream Mailflare security port — 2026-12-08

Kite is a fork of [hieunc229/mailflare](https://github.com/hieunc229/mailflare) (AGPL-3.0). The previous round,
[`mailflare-review-2026-11-08.md`](mailflare-review-2026-11-08.md), covered upstream up to `d4dc8337` (#262,
2026-11-06). Kite then ported #237, #247, #266–#269, #279 and #281, so `d4dc8337` is the sync point. This round
reads upstream up to `867a88a3` (2026-12-07) and records what Kite took for its security fixes. Bug and speed
fixes from the same range follow in their own pull request and record.

Each fix ports the idea in Kite's own code, with a test that fails without it. Nothing here copies upstream UI.
Attribution is in `NOTICE`.

## Taken

### 1. JMAP upload ids and plain object keys

**Upstream:** `26c461ca` (GHSA-2pwc).

`readUpload` and `deleteUpload` (`src/lib/jmap/blobs.ts`) accept only the ids `storeUpload` issues (`upl_…`), so a
blob id cannot name a key outside the caller's own upload prefix. As a second layer, the file bucket of the Node
runtime (`server/runtime/file-bucket.ts`) and the S3 client (`src/lib/storage/s3-utils.ts`) refuse any key with a
`.` or `..` segment (`assertPlainObjectKey`, `src/lib/storage/object-key-utils.ts`), because both resolve such
segments into another path or URL. R2 itself treats keys as opaque and needs no change.

Test: `tests/jmap-upload-ids.test.mjs`.

### 2. Disabled accounts stop forwarding mail and calling webhooks

**Upstream:** `abdec09c` (GHSA-rg7w-93gf-m7vg).

`getAccountForwardingDestination` (`src/lib/email/account-forwarding.ts`) returns nothing for a disabled or
deleted account, and `dispatchWebhooks`/`attemptDelivery` (`src/lib/email/webhooks.ts`) send nothing for one
(`isActiveAccount`, `src/lib/auth/account-active.ts`); a delivery already queued is marked failed with "Account is
disabled" and keeps its payload. A retry queued before the webhook itself was switched off now stops the same way
(upstream already had that rule). Deleted accounts already lost their webhooks through the foreign key cascade.
Upstream's mailbox-level forward rules do not exist in Kite.

Test: `tests/disabled-account-outbound.test.mjs`.

### 3. Templates are private like drafts

**Upstream:** `abdec09c` (GHSA-rg7w-93gf-m7vg), which added a `private_draft` flag and a migration.

Kite keys draft privacy on the status, not on a flag, so no migration is needed: `PRIVATE_STATUSES`
(`src/lib/messages/draft-privacy-utils.ts`) now holds `draft` and `template`, and `isHiddenDraft`,
`visibleDraftsCondition` and `isDraftMoveRefused` use it. Before, `GET /api/messages?status=template` and
lookups by id showed another member's templates in a shared mailbox. The assistant's own inline draft checks
(`thread-context.ts`, `compose.ts`, `tool-messages.ts`, `edit-draft.ts`) now go through the same helpers. A
template never changes status; it is deleted through the Templates API.

Test: the last test of `tests/draft-privacy.test.mjs`.

### 4. Booking fails closed without its rate limiter

**Upstream:** `53707489` (#533).

`allowBookingAttempt` (`src/lib/booking/rate-limit.ts`) refuses when `BOOKING_RATE_LIMIT` is not bound or throws.
Both runtimes bind it. Upstream's other half, cleaning the booker's name in the host's confirmation mail, does not
apply: Kite's booking sends no mail.

Test: `tests/booking-rate-limit.test.mjs`.

### 5. Wrong second-factor codes are limited per account

**Upstream:** `420142fa` (GHSA-866v).

`/api/auth/mfa/verify` writes an `auth.second_factor_failed` audit row before checking the code and refuses (429)
once an account has more than 5 in 15 minutes, from any address or login challenge
(`src/lib/auth/second-factor-attempts.ts`). A correct code removes its own row. The login challenge is now
consumed with `RETURNING`, so two requests cannot both complete one. Upstream's device sign-in route does not
exist in Kite.

Test: `tests/second-factor-attempts.test.mjs`.

### 6. Inbound bodies are capped while they are read

**Upstream:** `28ba9515`, `cc78f147` (GHSA-fpmw-ppx3-4m3j).

`readRawBody` (`src/lib/http/request.ts`) refuses a declared length over the cap and stops reading a chunked body
as soon as it crosses it; `readJsonBody` and `readFormDataBody` use it. The Resend event route caps its body at
256 KiB and the SES route at 512 KiB before anything else reads it, and the relay route (`/api/inbound`) refuses a
request without the relay's signature headers before reading its body, then reads at most 25 MiB.

Test: `tests/request-body-cap.test.mjs`.

### 7. postal-mime 4.2.1

**Upstream:** `15281e6e` (upstream moved from 2.x; Kite was already on 4.2.0).

4.2.1 reads whitespace and comments around a dot of an address's domain as folding, so
`billing@victim.example .allowed.example` is the domain a DMARC verifier reads, not `victim.example`, and looks up
boundary lines instead of comparing each with every open boundary. `parseRawMime` also maps
`EMAXFORWARDEDADDRESSES` to `MimeLimitError`.

Test: `tests/mime-address-domain.test.mjs` (fails on 4.2.0).

### 8. Realtime sockets end with their session

**Upstream:** `19b8b198` (GHSA-cjvr-ggfh-vgm5).

The Worker passes the session's token hash to the `RealtimeHub` Durable Object, which stores it with the socket;
the Node stand-in (`server/runtime/realtime.ts`) does the same. Before sending a notification or answering a
revision ping, both read the user's live sessions (`liveSessionKeys`, `src/lib/realtime/sessions.ts`: unexpired
and the account not disabled, from the primary) and close every other socket with 1008. Sockets opened before this
release carry no key and are closed on their next message; the client reconnects. Upstream's push changes do not
apply (Kite has no Web Push or native push).

Test: `tests/realtime-module-notice.test.mjs`.

### 9. A parent or subdomain of another account's domain

**Upstream:** `1b3369a6` (GHSA-wq38-466q-qhw7).

Adding a domain (with or without DNS) and adopting a Cloudflare zone for a skipped domain refuse a hostname that is
a parent or subdomain of another account's domain (`assertNoRelatedDomain`, `src/lib/domains/ownership.ts`). The
zone id check missed these on the manual zone. `POST /api/domains/check`, which asks Cloudflare about a name, now
needs domain management permission.

The same commit stops a custom AI provider's redirects. Kite's model clients (`src/lib/agent/model.ts`) now pass
`withoutRedirects` (`provider-url-utils.ts`), so a request and the mail in it are never sent on to a host the saved
provider URL did not name; model listing already refused redirects. Its other parts do not apply: Kite's threat
lookups call only abuse.ch's fixed hosts, and import jobs travel on the queue as a job id, never with the password.

Tests: `tests/domain-skip-dns.test.mjs`, `tests/domain-check-permission.test.mjs`, `tests/agent-provider-url.test.mjs`.

### 10. A fresh proof for sensitive changes

**Upstream:** `9ab817bc` (GHSA-8xf8-rgr9-gjmv), and the confirmation for new keys in `587f3629`
(GHSA-rg7w-93gf-m7vg).

A signed-in session alone no longer changes how an account is reached or signed in to. Creating an API key, an MCP
key or a JMAP app password, allowing an app to connect over MCP OAuth, setting a new recovery or forwarding
address, adding or removing a passkey, starting two-step enrolment, making new recovery codes, an admin setting
another account's password or forwarding address, resetting its second factors and transferring the primary admin
role all need a step-up proof from the last ten minutes. `POST /api/auth/step-up` takes the password, an
authenticator code or a passkey (`POST /api/auth/step-up/passkey` for the options, bound to the session), and
records the proof as an `auth.step_up` audit row; the browser holds an httpOnly, `SameSite=Strict` cookie
(`kite_step_up`, path `/api`) naming that row and a random secret whose SHA-256 the row keeps, together with the
SHA-256 of the session token. `currentStepUp` (`src/lib/auth/step-up.ts`) accepts it only for the same user,
session and secret within the window, read from the primary, so a stolen session cookie alone, or a proof from
another session, proves nothing, and no migration is needed. With two-step sign-in on, a password change needs the
second factor (a code or a passkey), not the password again.

Routes answer 403 `STEP_UP_REQUIRED` with the methods the account has; `authFetch` opens one shared "Confirm it's
you" dialog (`src/components/step-up/`, the same in the glass and classic designs) and resends the request once.
Settings no longer has its own password fields for passkeys and enrolment. Turning two-step sign-in off still asks
for the password and a code together, the one place that needs both. Unlike upstream, Kite keeps the proof in the
audit log rather than a session column, and calendar subscription links are created without one (they open one
read-only feed and end with every security change).

Test: `tests/step-up-proof.test.mjs` (and `tests/passkeys.test.mjs`).

### 11. Security changes end API keys and connected apps too

**Upstream:** `587f3629` (GHSA-rg7w-93gf-m7vg).

A password change, a reset link, turning two-step sign-in on or off and an admin resetting second factors now end
every API key, MCP key, app password, MCP OAuth connection and calendar link of the account, along with every other
session (`endAccessStatements` and `revokeApiCredentials`, `src/lib/auth/session.ts`, in the same batch as the
change). The current session stays. The answer says in one line what ended (`revokedAccessText`,
`src/lib/auth/step-up-utils.ts`), for example "Signed out 2 other sessions and removed 1 API key and 1 connected
app.", which Settings shows.

Test: `tests/step-up-proof.test.mjs`.

## Not taken yet

- Upstream's Web Push and device key parts of these commits: Kite has neither. Its separate app passwords are
  Kite's JMAP API keys, which items 10 and 11 cover.

## Already covered (from the triage)

Password-reset Host header (needs `APP_URL`), alias takeover, JMAP folder rename, cross-site requests (global
check), IPv6 SSRF (byte-level address check), thread-participant matching, ORGANIZER and reply-split denial of
service, and the forwarding loop marker (HMAC) were already handled in Kite.
