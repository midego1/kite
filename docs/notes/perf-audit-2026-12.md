# Performance audit, December 2026

Question: the app must feel "ultra fast". Would a backend in Rust or Go be much faster? Where does the time actually go?

Short answer: **no**. Almost all server time is spent *waiting on D1 round trips*, made one after another, and on SQL that scans a whole folder for every page. The JavaScript itself costs a few milliseconds per request. A Rust or Go backend makes the same D1 round trips over the same network. The things that would make Kite feel fast are, in order: fewer *serial* D1 round trips and running the Worker next to D1, a shorter start-up waterfall in the browser, folder queries that cost O(page) instead of O(folder), and opening a message without a server round trip (prefetch, optimistic moves, a local cache).

Measured on commit `9d9e03e7` (release 2026.11.17.2). Nothing here was deployed or run against production.

## How this was measured

- **Server, per request.** A local-only patch (not committed; it wraps `fetchWithD1Session` in `src/lib/d1-session.ts`) proxied the D1 binding and every session it opens, and logged for each request: the number of D1 calls, the number of **waves** (groups of calls that overlap in time; waves are what costs a round trip each), D1 time and wall time. Routes were run 5 times each against `vite dev` (local workerd + miniflare D1) with the e2e seed (15 messages) and again after adding 30,000 synthetic messages in 12,051 threads (14k of them in the Inbox, 3,000 attachments) to the admin's mailbox. Numbers below are medians.
- **SQL.** The same queries were timed with SQLite directly (`EXPLAIN QUERY PLAN` plus timing) on the 30k database and on a copy grown to 120k messages (55k in the Inbox).
- **Browser.** A production build (`npm run build`, served by `vite preview`, local workerd) was traced with Playwright/Chromium: desktop 1440×900, phone 390×844 with 4× CPU throttling, and phone with 4× CPU plus slow-4G network (150 ms RTT, 1.6 Mbit/s). Cold browser cache each run. Local preview serves JavaScript **uncompressed**, so network-throttled numbers are pessimistic; compressed sizes are computed separately.
- **Worker.** `npm run quality:report` (bundle sizes), `wrangler check startup` (start-up CPU profile, local) and a Node micro-benchmark of `parseRawMime`, `sanitizeStoredEmailHtml` and JSON on synthetic newsletters.

Local D1 calls cost 2–4 ms each, which is roughly what a D1 call costs from a Worker running *next to* the database. In production each wave costs one Worker↔D1 round trip: a few ms when the Worker runs in the same region as the D1 primary, 20–40 ms one region away, 70–150 ms from another continent. `wrangler.jsonc` sets no `placement`, so the Worker runs in the colo closest to the *user*, and every wave pays that distance.

### Per-route cost (30k messages, local, medians)

| Route | Server ms | D1 calls | Waves | Response |
| --- | ---: | ---: | ---: | ---: |
| `GET /api/auth/me` | 32 | 4 | 3 | 0.5 KB |
| `GET /api/mailboxes` | 72 | 19 | 11 | 1.1 KB |
| `GET /api/messages/counts?mailboxId=…` | 44 | 6 | 5 | 0.5 KB |
| `GET /api/messages` Inbox, conversation view (default) | 186 | 17 | 16 | 24 KB |
| `GET /api/messages` Inbox, flat | 66 | 15 | 14 | 22 KB |
| `GET /api/messages` Inbox, All mailboxes | 174 | 17 | 16 | 24 KB |
| `GET /api/messages` search `invoice` | 327 | 20 | 17 | 25 KB |
| `GET /api/messages/navigation` Inbox | 155 | 5 | 5 | **463 KB** |
| `GET /api/messages/[id]` | 38 | 8 | 6 | 4 KB |
| `GET /api/messages/[id]/thread` (6 messages) | 44 | 11 | 11 | 12 KB |
| `GET /api/messages/[id]/summary` (no provider set up) | 70 | 17 | 17 | 72 B |
| `GET /api/messages/[id]/notes` | 35 | 5 | 5 | 42 B |
| `GET /api/agent/suggestions?status=open&mailboxId=…` | 47 | 8 | 8 | 0.1 KB |
| `GET /api/contacts/avatar` (answers 404) | 69 | 16 | 16 | 9 B |
| `POST /api/messages/bulk` archive / inbox / read | 41–49 | 6–7 | 6–7 | <0.2 KB |
| `POST /api/messages/[id]/star` | 39 | 6 | 6 | 16 B |

With the 15-message seed the Inbox list is 85 ms with the same 17 calls in 16 waves: the wave count does not depend on data size, the scans below do.

### What a wave count means in production

Critical path = the waves that have to happen one after another before the user sees the result.

| Interaction | Serial waves on the critical path | 3 ms/wave (Worker next to D1) | 25 ms/wave (one region away) | 90 ms/wave (other continent) |
| --- | ---: | ---: | ---: | ---: |
| Open app → Inbox list (`auth/me` → `mailboxes` → `messages`) | 3 + 11 + 16 = 30 | 90 ms | 750 ms | 2.7 s |
| Open a message (page RSC → `[id]` → `thread`) | 2 + 6 + 11 = 19 | 57 ms | 475 ms | 1.7 s |
| Archive from the reader until the list is settled (`bulk` → list refetch) | 7 + 16 = 23 | 69 ms | 575 ms | 2.1 s |
| Search | 17 + 150–600 ms SQL | 50 ms + SQL | 425 ms + SQL | 1.5 s + SQL |

These come on top of browser↔Worker round trips and the client start-up below. Where the production D1 primary sits relative to the people using Kite decides which column applies; check the database's location in the Cloudflare dashboard. Someone in the Netherlands with a D1 primary in Western Europe is in the first two columns; anyone in the Americas or Asia is in the last.

### Browser, production build, 30k messages

| | Desktop, no throttling | Phone, 4× CPU | Phone, 4× CPU + slow 4G (uncompressed, pessimistic) |
| --- | ---: | ---: | ---: |
| Document (TTFB / done) | 41 / 110 ms | 59 / 286 ms | 30 ms / 2.8 s |
| First contentful paint (start-up screen) | 136–168 ms | 380 ms | 4.6 s |
| First API request leaves the browser | 575 ms | 1.29 s | 12.6 s |
| `/api/mailboxes` answered | 1.01 s | 1.87 s | — |
| Inbox list request starts → answered | 1.05 → 1.59 s | 2.03 → 2.26 s | — |
| **Inbox rows visible** | **1.66–2.09 s** (median 2.07 s) | **2.96 s** | 15.0 s |
| Total blocking time / longest task | 127–171 ms / 157 ms | 1.25 s / 333 ms | 1.1–1.4 s / 392 ms |
| Click a row → thread shown | 559 ms | 1.27 s | 1.5–1.6 s |
| JS files / bytes before rows show | 239 files, 1.75 MB raw, **549 KB gzip** (478 KB brotli) | same | same |
| Requests before the page is idle | 26 API + 22 RSC prefetches (1.08 MB uncompressed) + 463 KB navigation | same | same |

That is with every server call taking tens of milliseconds locally. In production add the wave costs above.

## Top 10 findings, ranked by user-visible impact

### 1. Every request makes 5–17 D1 round trips one after another, and the Worker is not placed near D1

**Evidence.** Wave counts in the table above: the Inbox list makes 17 D1 calls in 16 waves, the thread 11 in 11, `/api/mailboxes` 19 in 11, the summary state 17 in 17, a contact avatar that does not exist 16 in 16. Almost none of these depend on each other:

- `src/app/api/messages/route.ts:366-439`: after the page query, eight enrichment loaders run one after another (thread counts, contact names, suggestion visibility then suggestions, Screener, send states, via, attachments, one-line summaries). `mailbox_agent_settings` is read three times (`ai_disabled` twice, `list_summaries` once).
- `src/lib/email/thread-view.ts:32-102`: message → access → thread rows → bodies → body keys → attachments → contact names → avatars → via, all serial; the last four are independent.
- `src/lib/auth/session.ts:45-53` (session, then user) and `src/lib/mailboxes/access.ts:41-94` (owned mailboxes, then shared) run in front of almost every route: 4 serial waves before the route's own work starts.
- `wrangler.jsonc` has no `placement`, so the Worker runs near the user, and each wave pays the user↔D1 distance (table above: 30 waves on the app-open path = 750 ms at 25 ms/wave).

**Fix.** (a) Turn on Smart Placement (`"placement": { "mode": "smart" }`) or pin placement near the D1 primary, so each wave costs a few ms; verify with the Workers analytics before/after. (b) Run independent loaders with `Promise.all` or one `db.batch`, and merge the reads of the same table. Target: list ≤ 4 waves, thread ≤ 3, auth 1. **Effort:** S for placement, M for the loaders.

### 2. The Inbox list waits for a three-step waterfall after start-up

**Evidence.** Desktop trace: document 110 ms → JS boot → `/api/auth/me` at 575 ms → `/api/mailboxes` (answered 1,009 ms) → `/api/messages` starts at 1,050 ms. The list hook is disabled until mailboxes load: `src/components/messages/message-folder-page.tsx:119-133` passes `!mailboxesLoading` to `useMessages` and `useMessageCounts`. On a phone with 4× CPU the first request leaves after 1.29 s and rows show at 2.96 s. The critical path holds 30 D1 waves (finding 1).

**Fix.** Start the list request in parallel with auth and mailboxes: the last mailbox scope is already in `localStorage` (`mailbox-provider-utils.ts`), and the server already checks scope (`resolveMailboxScope`) and answers 404 for a mailbox you cannot read. Better: one `GET /api/bootstrap` that returns user, mailboxes, counts and the first list page in one Worker request with its D1 calls in 2–3 waves, or inline that payload into the document. **Effort:** M.

### 3. Conversation view (the default) costs O(folder size) per page, and search is worse

**Evidence.** `src/app/api/messages/utils.ts:25-54` computes `row_number() over (partition by coalesce(thread_id, id) || char(31) || coalesce(mailbox_id, ''))` over *every* row in the folder and a `count(distinct …)` over the same rows, for every page. The key expression does not match the indexed `coalesce(thread_id, id)`, so SQLite sorts in temp B-trees:

| Query (Inbox, conversation view) | 14k rows in Inbox | 55k rows in Inbox | Flat view equivalent |
| --- | ---: | ---: | ---: |
| `count(distinct key)` | 36 ms | 143 ms | `count(*)` 2–7 ms |
| window page of 25 | 40 ms | 165 ms | 0.0 ms (index range) |
| search `invoice`, count + window | 58 + 96 ms | 234 + 360 ms | — |

D1 runs one SQLite per database on one thread, so these scans also queue every other request of the install behind them, and each list call reads every Inbox row (D1 rows-read billing). The search plan drives from `messages_starred_idx` over the whole mailbox and probes FTS, instead of starting from the FTS hits. Measured locally on a fast CPU; D1 is usually slower.

**Fix.** Keep a `conversations` row per (mailbox, thread) with folder/status, newest message id and time, message and unread counts, attachment flag, maintained by triggers like `messages_fts`; the list becomes an index range scan with `LIMIT 25` and the total a lookup. Until then: cache the total per folder revision and compute the window only over the first N heads. For search, select FTS rowids first and join. **Effort:** L (migration, triggers, backups list, both runtimes).

### 4. `/api/messages/navigation` returns the whole folder on every Inbox open

**Evidence.** `src/app/api/messages/navigation/route.ts:81-91` selects every message of the folder, without a limit, for previous/next navigation: 463 KB of JSON and 49 ms of SQL for a 14k Inbox, 203 ms and about 1.8 MB for 55k. It is requested on every Inbox open (trace, next to the list) and again on phone when a message opens, and refetched after every change.

**Fix.** Return only the neighbours of the open message (keyset query before/after its `created_at, id`), or derive previous/next from the loaded list pages and fetch the next page when the user steps past the end. **Effort:** S–M.

### 5. Opening a message is three round trips in a row, plus a fan-out of slow side calls

**Evidence.** Click → RSC request for `/inbox/msg_…` → `GET /api/messages/[id]` (6 waves) → only then `GET /api/messages/[id]/thread` (11 waves), because `useMessageThread` waits for the `threadId` the detail call returns (`src/app/(dashboard)/inbox/[messageId]/page.tsx:87`, `src/components/messages/use-message-thread.ts:12`), although the list row already has it and the thread response already carries the bodies. In parallel: summary state (17 waves even with no AI provider configured, `src/lib/agent/summaries/service.ts:58-230`), notes, two suggestion lists, and two contact avatar requests at 16 waves each that answer 404. Measured: 559 ms desktop, 1.27 s phone, with zero network latency; 19 waves on the critical path.

**Fix.** Open the reader without an RSC navigation (client state plus `history.pushState`), request the thread directly with the row's `threadId`, drop the separate detail call, answer summary availability from a cached flag before any per-message work, and include `fromContactHasAvatar` so no avatar request is made when there is none. **Effort:** M.

### 6. 22 RSC prefetches on app open, and the message ones are never used

**Evidence.** Before the page is idle the browser fetches 22 RSC payloads (1.08 MB uncompressed): `/drive`, `/finance`, `/snoozed`, `/settings/inbox`, `/admin`, `/calendar`, `/storage`, `/backups`, … and one 49 KB payload per visible message row (`<Link href={row.href}>` at `src/components/messages/message-list-row.tsx:215` and `:402`). Each runs a server render with its own auth queries. A click on a prefetched row then requests the same route again with a different `_rsc` key (`Q3BF…` prefetched, `8z3I…` on click), so the prefetch is not reused. The payloads hold only the page shell; the data comes from the API anyway.

**Fix.** `prefetch={false}` on message rows and rarely used navigation links (or prefetch on hover/intent only); replace with a JSON prefetch of the thread (finding 9). **Effort:** S.

### 7. Moves are not optimistic, and every change refetches everything

**Evidence.** Archive, trash and move from the reader wait for `POST /api/messages/bulk` (6–7 waves), then fire `kite:messages-changed` (`src/components/message-actions/utils.ts:40-56`), which clears every cached list and count (`src/hooks/use-messages.ts:78-90`, `src/hooks/utils.ts:94-99`) and refetches the list (16 waves), counts, navigation (463 KB) and the open thread. Only read/unread and star are optimistic (`src/components/messages/message-folder-page.tsx:405-417`, `src/components/messages/use-message-list-row.ts`). A realtime event triggers the same full refetch.

**Fix.** Remove the row (and adjust counts with `dispatchMessageCountsDelta`) before the request, roll back on error as the read path already does, and revalidate only what changed (counts and the current page, not every cached list). **Effort:** M.

### 8. 549 KB of gzip JavaScript and ~0.5–1 s of main-thread work before the first data request

**Evidence.** 239 scripts (1.75 MB raw, 549 KB gzip, 478 KB brotli) load before the rows show; the first API request leaves 465 ms after the document on desktop and about 1 s on a 4× throttled phone; total blocking time 127–171 ms desktop, 1.25 s phone (longest task 333 ms). The composer is loaded eagerly on the Inbox (`compose-form` 19.6 KB gzip, `rich-text-utils` 19.8 KB gzip). Largest chunks: `index` 66 KB, `framework` 68 KB, `vinext` 42 KB, `message-folder-page` 24 KB, `route-title` 22 KB, `list-beside-reader` 21 KB (gzip). Client total 3.41 MB raw / 1.09 MB gzip in 429 files. The start-up screen (`LoadingTransition`) holds the mailbox until the auth answer arrives, so the boot cost and the waterfall in finding 2 add up.

**Fix.** Load the composer on first use; defer providers that are not needed for the first list (below); look into what `index` and `route-title` pull in; render the list shell from the server with the first page inlined. **Effort:** M.

### 9. No local cache, no prefetch of the next thread

**Evidence.** List, count and detail caches are in-memory `Map`s (`src/hooks/utils.ts:81-99`, `src/lib/messages/detail-cache.ts`), lost on reload, so every app open is a cold network load. Nothing prefetches the thread of the next row or of a hovered row (no `fetchCachedMessageDetail`/thread prefetch outside the open path; `primeMessageDetail` only primes from list data, which has no bodies). The service worker deliberately has no fetch handler (`public/kite-sw.js:1`).

**Fix.** Persist the last list pages, counts and recent threads in IndexedDB and paint them at once on start (stale-while-revalidate, keyed per user and mailbox, cleared on sign-out); prefetch the thread JSON of the next row after a message opens and on hover after ~100 ms. **Effort:** M.

### 10. App open fires 26 API calls, several of them admin, module or duplicate calls

**Evidence.** On open the browser sends 26 API requests: admin-only cards (`/api/admin/overview` 8 calls, `/api/admin/storage` 12–13, `/api/backups/health` 9, `/api/admin/database-size`), `/api/finance/badge` and `/api/finance/subscriptions`, `/api/calendar/events`, `/api/external-accounts` **twice**, `/api/agent/suggestions` twice (all mailboxes and the selected one), `/api/version`, `/api/settings/shortcuts`, `/api/branding`, `/api/domains`, `/api/migrations/pending`, `/api/admin/alerts/active`. Each repeats the 4 auth waves on the D1 primary (finding 1), competes with the list for the browser's connections on a phone, and adds load to the single-threaded database.

**Fix.** Defer everything not on screen until after the first list paint (`requestIdleCallback`), merge the small status calls into the bootstrap call of finding 2, and de-duplicate the external-accounts request. **Effort:** S–M.

### Further findings (smaller)

- **Auth always reads the D1 primary.** `getUserFromSession` uses `primaryDatabase` (`src/lib/auth/session.ts:43-45`) for 2 serial queries on every request, so read replicas never help the first two waves. A single join (`sessions` ⨝ `users`) halves it; a short isolate cache keyed by token hash with revocation through the existing session delete would remove it from most requests.
- **`/api/mailboxes` does full-table reads per mailbox.** `getMailboxDomainAddresses` (`src/lib/mailboxes/domain-addresses.ts:38-46`) reads *every* row of `mailboxes` and `mailbox_aliases` in the install, once per mailbox (`src/app/api/mailboxes/route.ts:70-76`), and `getPersonalIdentityForAddress` (`src/lib/profile/sync.ts:70-77`) repeats it in a loop for the contact avatar route. Cost grows with the install's size; one query for all mailboxes would do.
- **Worker start-up.** Bundle 8.70 MiB / 2.11 MiB gzip per `wrangler check startup` (quality report: 8,904,856 raw / 2,518,638 gzip in 1,208 files, ceiling 9,330,000 / 2,630,000; Cloudflare's limit is 10 MB gzip). Start-up CPU 137 ms active locally, of which 45 ms in the module capability `schemas` chunk (zod schemas and JSON Schema conversion built at import time), 13 ms `invoke`, 10 ms `translator`, 9 ms `db`. Only cold isolates pay it; making the capability registry lazy would cut about a third.
- **List virtualization** is not needed while pages are 25 rows; it becomes relevant only with infinite scroll.

## Rust/WASM (or Go) verdict

**Not on the request path.** Per request, the Worker spends a few milliseconds of JavaScript (routing, Drizzle query building, JSON for a 24 KB page: serialising a 25-row list takes 0.03 ms) and 70–95 % of its wall time waiting for D1. A Rust Worker (workers-rs) calls the same D1 binding over the same network and makes the same round trips; it would save single-digit milliseconds against 0.1–2.7 s of waves and scans. Go on Workers means TinyGo/WASM, with the same constraint and a larger binary. Moving the backend off Workers to a Rust or Go server would only help if the database moved with it into the same process, which is what the self-hosted Node runtime already does with better-sqlite3: the lesson is co-locating compute and data, not the language.

**Where CPU-bound JS exists** it is off the critical path, in the inbound queue consumer (Node on this machine; Workers V8 is comparable):

| Work | Typical | Large |
| --- | ---: | ---: |
| `parseRawMime`, 33 KB message (20 KB HTML) | 3.6 ms | |
| `parseRawMime`, 142 KB message (100 KB HTML) | 9.3 ms | |
| `parseRawMime`, 553 KB message (400 KB HTML) | | 31.6 ms |
| `parseRawMime`, 7.1 MB message (5 MB attachment) | | 139 ms (base64 decoding) |
| `sanitizeStoredEmailHtml`, 20 / 100 / 400 KB | 1.0 / 5.0 ms | 17.3 ms |
| `htmlToReadableText`, 100 KB | 0.3 ms | |

A WASM parser (for example the `mail-parser` crate) might be 2–4× faster on the large cases, saving roughly 10–100 ms on a background job that already waits seconds for queue batching, while adding a WASM module of 1–3 MB to an 8.7 MB Worker (start-up time on every cold isolate) and copying each raw message into WASM memory and each HTML string across the UTF-16/UTF-8 boundary. Not worth it. If the 5 MB attachment case matters, decoding base64 with the platform's native `Uint8Array.fromBase64` where available is the cheaper win. Search runs inside SQLite FTS5 (C) and crypto uses Web Crypto (native) already.

## Proposed order of pull requests

1. **Placement.** Add Smart Placement (or a placement hint near the D1 primary) in `wrangler.jsonc`; compare Workers analytics wall time for `/api/messages` before and after. S. Largest gain for users far from the database; no code change. Check the Durable Object and email handlers are unaffected.
2. **Auth and scope in one wave each.** Join session and user; run the owned and shared mailbox reads in parallel (or one `UNION`); an isolate cache for the session row. S. Removes 2–3 waves from every request.
3. **Parallel loaders.** `Promise.all`/`db.batch` in the list enrichment, thread view, summary state and avatar routes; read `mailbox_agent_settings` once; fix the per-mailbox full-table reads in `domain-addresses.ts`. M. List 16 → ~4 waves, thread 11 → ~3.
4. **Message open without an RSC round trip.** `prefetch={false}` on rows and rare links; open the reader client-side; fetch the thread with the row's `threadId`; drop the detail call; cheap summary availability; no avatar request without an avatar. M.
5. **Bounded navigation.** Neighbours only, from a keyset query or the loaded pages. S–M.
6. **Start-up path.** Do not gate the list on `/api/mailboxes`; a bootstrap endpoint (user, mailboxes, counts, first page); defer admin, finance, calendar, version and other calls until after first paint; load the composer lazily. M.
7. **Optimistic moves and targeted revalidation.** Archive, trash, move, spam and snooze remove the row at once and roll back on error; invalidate only counts and the current page. M.
8. **Conversations table.** Migration with triggers maintaining one row per (mailbox, thread), list and totals from it, FTS-first search; backup and restore lists per AGENTS.md. L. Makes the default view O(page) and frees the single D1 thread.
9. **Local cache and prefetch.** IndexedDB stale-while-revalidate for the last list pages, counts and recent threads; prefetch next/hovered thread JSON. M.
10. **Worker start-up.** Build the module capability schemas lazily. S.

Pull requests 1–5 are small to medium, independent and together remove most of the waiting; measure after each with the method above (the instrumentation patch is a ~120-line wrapper around `fetchWithD1Session` and can be recreated from this description).
