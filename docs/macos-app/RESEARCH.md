# Kite for macOS: research and plan

Status: research and proposal, 7 December 2026. Nothing is built. No app code, no PRs. "Kite" is a working name throughout.

> **Superseded in part (15 December 2026).** This is the background research the plan builds on: Mailflare's Mac app, the Kite API and the backend gaps are still current (re-checked at `e99e26da`). Its recommendations are not. After the A/B test of both spikes Michiel chose Rust + GPUI instead of native Swift, and **every recommendation in section 7** (minimum macOS, Intel, repository, bundle id, Swift core and the rest) is superseded by the decisions in section 6 of [PLAN.md](PLAN.md), the plan to build from.
>
> The backend PRs are numbered differently there. This note's B1 (sign-in for apps) is PLAN's B1, B2 (change log) is B2, B3 (Kite JMAP capability) is B5, B4 (realtime for tokens) is B3, B5 (undo send) is B6 and B6 (push relay) is B7. PLAN's B4 (FTS5 for JMAP search) is new.

The brief: a macOS app for Kite that is clearly better than Mailflare's Mac app, wears the new glass design ([`docs/kite-inbox/`](../kite-inbox/) on `main`: `HANDOFF.md`, `DESIGN.md`, `PRODUCT.md`, `PLAN.md`, screenshots), and above all is **ultra fast**: instant launch, instant list scroll and thread open, instant search, offline reading.

The short answer: a **native Swift app (SwiftUI shell, AppKit for the message list and window chrome) on a local SQLite store (GRDB, WAL, FTS5)**. The UI only ever reads the local database; a background sync engine talks to Kite over **JMAP**, which Kite already serves, once Kite gains a change log (`Email/changes`), token sign-in for apps (OAuth with PKCE, reusing the MCP authorization server) and a token-authenticated realtime stream. Distribution is direct download, Developer ID signed and notarized, updated with Sparkle. Sections 1 to 7 give the evidence and the details; the numbered open questions are in section 7.

---

## 1. Mailflare's macOS app

Kite is a fork of Mailflare (`docs/upstream/mailflare-review-2026-11-08.md`), so its Mac app is the closest comparison there is, and its server already has backend pieces we lack.

### 1.1 What it is

| Fact | Source |
|---|---|
| Repository `hieunc229/mailflare-macos`, AGPL-3.0, Swift only, created 21 October 2026, 136 stars, release 1.8 on 30 November 2026 | https://github.com/hieunc229/mailflare-macos (GitHub API, 7 December 2026) |
| "A fast Mac mail app for your Mailflare server, Gmail, Outlook, iCloud and more"; mail saved on the Mac, opens fast, works offline | README: https://github.com/hieunc229/mailflare-macos#readme |
| Sign-in with password, app password or QR code; other providers over IMAP/SMTP (Outlook via OAuth with PKCE); many accounts; unified or per-address inbox | README |
| Offline actions queued and replayed on reconnect; next message read ahead; "Settings → Storage" sets how much of each folder stays local | README |
| Search from the title bar over everything stored, server search for older mail, unread/flagged filters | README |
| Rich text compose, templates, quick reply under the message, image editor for attachments (crop, arrows, redact) | README |
| AI: writer and a chat assistant with OpenAI/Anthropic/OpenRouter/Groq/Ollama keys stored in the Keychain, MCP servers, batch personal emails | README |
| Notifications, Dock badge, light and dark mode, keyboard shortcuts (all ⌘-chords: ⌘N, ⌘R, ⇧⌘R, ⇧⌘F, ⌘⌥F, ⌘⌫, ⌘↩) | README |
| Requires macOS 15.3 or later | README |
| Self-updates from GitHub releases | README; `Mailflare/Store/AppUpdater.swift` |
| Paid tier: "Mailflare Pro" through Paymug license keys, or unlocked when the server holds a Pro/Team license; 14-day offline grace | `Mailflare/Store/LicenseManager.swift`; issue #12 (seat purchase request) |

### 1.2 Stack (from the public source)

- **UI:** SwiftUI. The window is a custom translucent chrome with a draggable sidebar (`Views/ContentView.swift`). The message list is a SwiftUI `ScrollView` with a hand-rolled window over the array (`ForEach(messages[start..<end])` in `Views/MessageListView.swift`), not `NSTableView` or `List`.
- **Reader:** `WKWebView` with JavaScript off and a warm-up web view created at launch so the first open does not pay for WebKit's process start (`WebViewWarmup` in `Views/ReaderView.swift`).
- **Engine:** a separate Rust crate, `hieunc229/mailflare-core` ("Core functionality for Mailflare Desktop and Mobile"), exposed to Swift and Kotlin through UniFFI: JMAP client, window-based sync, SQLite store (WAL + FTS5), a persistent action queue, ammonia HTML sanitizer, IMAP IDLE, SMTP, OAuth. README: https://github.com/hieunc229/mailflare-core
- **Sync:** `Email/changes` from the stored state (200 per round), falling back to "newest 200 per leaf mailbox" when the server cannot compute changes; background upkeep prefetches the newest 100 inbox bodies and pages older mail into each folder up to an offline depth (1,000 by default). Every write applies locally and enqueues an action in one transaction; sends run in recorded steps so a retry resumes. (mailflare-core README, "Behaviour notes".)
- **Server side it relies on** (all in upstream Mailflare, none of it in Kite): a JMAP change log with triggers (`drizzle/migrations/0064_add_jmap_changes_and_devices.sql`), device sign-in that turns a password into a `jmap`-scoped device key (`src/app/api/auth/device/route.ts`, `src/lib/auth/device-keys.ts`), and native push through APNs, directly or via a `mailflare-relay` Worker that holds the APNs key (`src/lib/push/native.ts`, `src/lib/push/relay.ts`). All added in upstream PR #154, 16 October 2026 (commit `c9137ca3b8`): https://github.com/hieunc229/mailflare/commit/c9137ca3b8
- **Updates:** its own updater, not Sparkle: downloads a release zip next to the running app, checks that it is signed by the same developer, swaps and relaunches (`Store/AppUpdater.swift`).
- **Entitlements:** an empty `Mailflare.entitlements`, so the app is not sandboxed.

### 1.3 Strengths worth matching

1. Local-first store with FTS5 and an offline action queue that survives restarts; sends that resume after a lost response.
2. Read-ahead of bodies and a pre-warmed WebKit process; remote content blocked by the renderer.
3. Delta sync (`Email/changes`) with a sensible fallback.
4. Multi-account, QR sign-in, Keychain for secrets.
5. Feature breadth: quick reply, templates, image redaction before sending, notifications and Dock badge.

### 1.4 Weaknesses we can beat

1. **Speed problems shipped and were fixed after users measured them.** Issue #10: on 1.7, launch sync walked "about 130 `Email/query` calls, one per folder of every mailbox … each sent only after the previous one … about two and a half minutes", and the list only refreshed when the walk finished. https://github.com/hieunc229/mailflare-macos/issues/10
2. **New mail by polling.** Issue #7: new mail arrived only on a once-a-minute poll; 1.8 still offers a 20 s to 15 min "new mail check interval" setting. https://github.com/hieunc229/mailflare-macos/issues/7 and `changelog/1.8.md`
3. **The list is a SwiftUI `ScrollView` with manual windowing**, which tends to stutter on long folders and fast scrolling compared with a cell-reusing `NSTableView`. (An inference from the code, not a measurement.)
4. **Dark mode for HTML mail is unreliable.** Issue #9. https://github.com/hieunc229/mailflare-macos/issues/9
5. **Two repositories that drift.** Issue #13: `main` did not build because the matching `mailflare-core` commits were not pushed; the core had no LICENSE file. https://github.com/hieunc229/mailflare-macos/issues/13
6. **Not sandboxed, custom updater** (no EdDSA appcast, no delta updates).
7. **Paywalled** (Pro license, seats), which Kite's "every feature free, no license keys" position rules out for us and turns into an advantage.
8. **Generic look and Mac-only shortcuts**: no single-key triage (J/K, E, #) matching the web app; no distinctive design.
9. **Breadth over depth**: a general IMAP client plus Mailflare. Kite's strengths (Screener, phishing warnings, conversation notes, mailbox sharing, For you, summaries) have no native surface there.

---

## 2. Kite today: the API a native client would use

### 2.1 What exists

| Area | What Kite has | Files |
|---|---|---|
| Browser session | `ep_session` cookie, 30 days, CSRF and Origin checks on mutations | `src/lib/auth/session.ts`, `src/lib/auth/cookies.ts`, `worker.ts` (`checkCsrf`) |
| Sign-in | Password, TOTP (`mfaRequired` + challenge), passkeys, password reset, account switching | `src/app/api/auth/*`, `src/lib/auth/totp.ts`, `src/lib/auth/passkeys.ts`, `docs/passkeys.md` |
| API keys | Bearer keys with scopes `send`, `read`, `jmap`, `notes` (plus module scopes), optional mailbox restriction | `src/lib/api/key-auth.ts`, `src/lib/api/scopes.ts`, `src/app/api/api-keys/route.ts` |
| OAuth 2.1 server | Authorization code + PKCE S256, dynamic client registration (RFC 7591), refresh tokens with rotation and reuse detection, RFC 8707 resource binding, grants listed and revocable. **Bound to the `/mcp` resource only**; redirect URIs must be https or loopback http, private-use schemes are refused | `src/lib/mcp/oauth/{service,utils,store,consent,http}.ts`, `src/app/api/oauth/*`, `src/app/.well-known/oauth-authorization-server/route.ts` |
| REST for the web app | Lists with cursors and `group=thread` (`threadMessageIds`, `threadCount`, `threadUnread`), counts per mailbox, thread, read/star/status/snooze, bulk actions, drafts and their attachments, send and undo send, summaries, translation, notes, unsubscribe, original MIME, attachment download and ZIP, remote image proxy, search (keyword and hybrid "by meaning") | `src/app/api/messages/**`, `src/app/api/drafts/**`, `src/app/api/send/**`, `src/app/api/search/route.ts`, `src/app/api/remote-images/route.ts`. Almost all are **session only** (`requireSessionUser`) |
| Public REST v1 | Messages (list with cursor, `q`, `mode=hybrid`, limit ≤ 100), send, mailboxes, notes; admin scopes for domains and accounts | `src/app/api/v1/**`, `docs/api.md`, `docs/openapi.json` |
| JMAP | Session, `Mailbox/get|query|set`, `Thread/get`, `Email/get|query|set|import`, `SearchSnippet/get`, `Identity/get|set`, `EmailSubmission/get|query|set`, blob upload/download, an EventSource. Auth: API key with `jmap` scope. Limits: 32 calls per request, 200 objects per get, 10 MB request | `src/lib/jmap/*` (`processor.ts` lists the methods, `constants.ts` the limits), `src/app/jmap/[[...segments]]/route.ts` |
| Realtime | WebSocket `/api/realtime` to a per-user Durable Object (hibernating), events `new_message`, `revision`, `agent_suggestion`, `message_summary`, `module_notice`. Requires the session cookie and a valid Origin | `worker.ts` (`handleFetch`), `src/lib/realtime/{hub,types.d,revision}.ts` |
| Change signal | Per-mailbox revision counters bumped by triggers on every message and folder write | `drizzle/migrations/0042_add_jmap_mailbox_revisions.sql`, `src/lib/realtime/revision.ts`, `src/lib/jmap/revision.ts` |
| Bodies | Sanitized HTML stored at delivery (`sanitizeStoredEmailHtml`); large imported HTML offloaded to R2 and read through `loadMessageBodies` | `src/lib/email/bodies.ts`, `src/lib/email/stored-html-utils.ts` |
| Attachments | Stored once in R2 (raw ranges or objects), risk gate on downloads (`?risk=1`, 409 `ATTACHMENT_RISK`), not applied to JMAP blob downloads | `src/lib/email/attachment-storage.ts`, `src/lib/email/attachment-risk.ts` |

### 2.2 What is missing for a fast native client

1. **Token sign-in for apps.** API keys are pasted by hand and the OAuth server only issues tokens for `/mcp`. A native app needs: a browser sign-in (so passwords, TOTP and passkeys keep working without the app ever seeing a password), PKCE, a redirect the app can catch (RFC 8252: a private-use scheme or loopback), a resource covering JMAP and the REST routes the app uses, refresh tokens, and a device list with revoke. Most of this exists in `src/lib/mcp/oauth/`; it needs a second resource and private-use redirect schemes.
2. **A change feed.** Every `/changes` method answers `cannotCalculateChanges` (`src/lib/jmap/emails.ts:193`, `mailboxes.ts:193`, `identities.ts:46`), and `messages` has no `updated_at`. A client can only re-query windows and diff them, which is exactly what made Mailflare's launch slow (issue #10). Kite needs a monotonic change log (sequence numbers) written by triggers, and `Email/changes`, `Mailbox/changes`, `Thread/changes`, `Identity/changes` on top. Upstream Mailflare did this in #154 (`jmap_changes` table, triggers, a pruning floor); it is AGPL like Kite and can be ported with attribution in `NOTICE`.
3. **Realtime for token clients.** The WebSocket needs the session cookie and an Origin header; the JMAP EventSource accepts tokens but **polls the database every `ping` seconds** (default 30, minimum 10) and says so in a comment (`src/lib/jmap/handler.ts`, `eventSource`). The app needs a pushed signal: the Durable Object hub accepting a bearer token, sending `StateChange` (or Kite's `revision`) the moment something changes.
4. **Kite features over the token.** JMAP leaves out Screener mail (`status = 'screening'` is excluded everywhere), has no snooze, no authentication warning or phishing signals, no mailbox colours, no notes, summaries, suggestions or translation. Those are REST routes behind `requireSessionUser`. Two fixes: a Kite JMAP capability with extra properties for mail state, and a "session or app token" guard on a short list of REST routes.
5. **Undo send over JMAP.** `EmailSubmission/set` is immediate and `final` (`src/lib/jmap/identities.ts:148`). Kite's undo send lives in `/api/send` + `/api/send/undo`. Either support RFC 8621 delayed submission (`sendAt` in the future, `undoStatus: pending`, cancel by setting `canceled`) or let the app use `/api/send` with the token.
6. **Send-as connected accounts.** `getAuthorizedSenderAddress` allows a connected account's address only with `connectedAccounts: true`, which `/api/send` and the drafts routes set and API keys, MCP and JMAP never do (CLAUDE.md, "Send-as"). The native composer is a composer; that rule needs an explicit decision for app tokens.
7. **Bulk body fetch is fine, initial windows need one request.** JMAP batching (32 calls, 200 ids, back-references) is enough for bodies. The first sync should ask for every role and folder in one request, not walk them; that is a client rule, but the server should keep `Email/query` with `inMailbox` cheap and index-backed for each role (check with `EXPLAIN` on D1).
8. **Push when the app is closed** (APNs). Not needed for a running Mac app; needed for iOS. A self-hosted server cannot hold our APNs key, so this means a small relay Worker run by the Kite project (upstream's design: the app trades its APNs token for an opaque handle; the server posts handle plus an encrypted preview to the relay).
9. **Attachment risk on the token path.** JMAP blob downloads skip the risk gate. The app should apply the same rules locally (port the pure `attachment-risk.ts` lists to Swift, or expose a `kiteRisk` property).

---

## 3. Architecture options

"Ultra fast" here means budgets, measured on a base M1 MacBook Air with 100,000 messages stored (targets, not measurements):

| Moment | Budget |
|---|---|
| Cold launch to a drawn, scrollable inbox | ≤ 400 ms; warm launch ≤ 150 ms. No network on this path |
| Scroll | 120 Hz on ProMotion, no dropped frame in a 100,000-row folder |
| Open a conversation whose bodies are stored | ≤ 50 ms to readable text (≤ 16 ms for plain-text mail) |
| Search as you type (local) | ≤ 30 ms per keystroke for the first 50 results |
| Archive, star, read, move | the row changes within one frame; the network follows |
| New mail on screen after the server stored it | ≤ 2 s while the app runs |

The design rule that makes these possible is the same for every option: **local-first**. The UI reads only the local database; a sync engine writes to it in the background; actions are written locally with an outbox entry in one transaction and replayed to the server; the UI redraws from database observation, never from a network response.

### 3.1 Options compared

| | Native Swift (SwiftUI + AppKit), GRDB/SQLite + FTS5 | Tauri 2 (Rust core, web UI in WKWebView) | Electron | Mac Catalyst (iPad app on Mac) |
|---|---|---|---|---|
| Launch | Fastest: one process, no JS runtime to boot, first screen is one indexed SQL query into a table view | Fast shell, but the UI waits for WebKit to load and run the React bundle (hundreds of ms) | Slowest: Chromium plus Node start, large bundle; 100+ MB app | Native, but UIKit-on-Mac startup and layout are heavier than AppKit |
| List scroll at 100k rows | `NSTableView` with cell reuse and fixed row heights: constant memory, the platform's best | Virtualized React list in WebKit: good but JS work per frame, GC pauses | Same as Tauri, in Chromium | `UICollectionView`: good |
| Thread open | Plain text natively; HTML in a pooled, pre-warmed `WKWebView` | HTML in an iframe in the same web view; fine | Fine | `WKWebView`, fine |
| Glass design | Real materials (`NSVisualEffectView`, SwiftUI materials, Liquid Glass on macOS 26), vibrancy that matches the system, cheap compositing in the window server | CSS `backdrop-filter` inside one web view; the POC's six blurred layers over an animated sky are the main CPU/GPU cost the web plan already worries about (`docs/kite-inbox/PLAN.md` 2.5) | Same as Tauri | Partial: UIKit materials, iPad-style chrome |
| Mac feel (menus, shortcuts, windows, services, Quick Look, drag and drop, Spotlight) | Complete | Possible, with Rust and JS glue for each | Possible, more glue | Weak: Catalyst apps feel like iPad apps; menus and windows are second class |
| Reuse of Kite's React components | None (the design tokens and behaviour carry over, the code does not) | High in theory; in practice Kite's components assume Next routes, server data hooks and the session, so a large share is rewritten anyway | Same as Tauri | None |
| iOS later | Yes: the sync engine and store are a Swift package; SwiftUI views partly shared | Tauri mobile exists but is young | No | Yes, it is the iPad app |
| Effort to MVP (one senior developer plus agents, rough) | 12 to 16 weeks | 10 to 14 weeks | 9 to 12 weeks | 14 to 18 weeks |
| Maintenance | One language for app and engine; Xcode and Apple's yearly SDK changes | Rust + TypeScript + Swift glue; two UI stacks to keep in sync with web | Chromium security updates forever; large downloads | Apple's least-loved Mac path |

### 3.2 Recommendation: native Swift

Native wins on every row that the brief ranks first: launch, scroll, open and search all come down to "one indexed SQLite read drawn by an AppKit view", with no JavaScript runtime between the user and the pixels. It also gives the glass design real system materials instead of the CSS blur stack the web plan has to budget for, and it leaves the door open to iOS with the same engine. The reuse promised by Tauri is mostly illusory for Kite: the web components are built around Next routes and the session, and the sync engine, the local store and the offline queue have to be written fresh in any option.

Why not a Rust core like Mailflare's: it buys Android, which is not on the table, and costs a second toolchain, generated bindings and the cross-repo drift that broke Mailflare's build (issue #13). A Swift package (`KiteKit`) shared by the macOS and later iOS targets is enough.

### 3.3 The shape of the app

```
KiteMac.app (SwiftUI App, AppKit where it matters)
├─ Window chrome: NSWindow, full-size content view, unified toolbar, sky layer
├─ Rail: SwiftUI (NavigationSplitView sidebar or a custom glass sheet)
├─ List: NSTableView in NSViewRepresentable, diffable updates from GRDB observation
├─ Reader: SwiftUI header and notices; body in a pooled WKWebView, or native text
├─ Compose: SwiftUI + NSTextView rich text (attributed string -> HTML)
└─ KiteKit (Swift package, no UI)
   ├─ Store: GRDB DatabasePool, WAL, migrations, FTS5, outbox
   ├─ Sync: JMAP client (URLSession, HTTP/2, gzip), per-account actor
   ├─ Realtime: WebSocket (URLSessionWebSocketTask) with backoff
   ├─ Auth: OAuth PKCE via ASWebAuthenticationSession, tokens in Keychain
   └─ Actions: optimistic write + outbox replay, undo
```

**Local store (GRDB, one database for all accounts so "All mailboxes" and global search span installs):**

- `account` (server URL, user, JMAP account id, capabilities, sync states), `mailbox` (Kite mailbox = address, colour), `folder` (role or user folder)
- `message` (summary columns only: ids, mailbox, folder/role, thread, from, to, subject, snippet, received at, read, starred, snoozed until, has attachments, size, Kite flags such as screener and auth warning), with the indexes the list needs: `(account, mailbox, role, received_at DESC)` and `(thread_id)`
- `conversation` (materialized per mailbox and thread: latest date, participants, message count, unread count) so the conversation list is one indexed read and the read mark's "unread share" is a column
- `body` (sanitized HTML and text, fetched lazily; separate so the summary table stays small and hot in the page cache)
- `attachment` (metadata; files cached on demand in `Caches/`, evictable)
- `message_fts` (FTS5, external content over subject, from/to names and addresses, snippet and body text; `unicode61 remove_diacritics 2`, prefix indexes `2 3`)
- `outbox` (pending actions with attempts, step and last error), `sync_state` (JMAP states, backfill cursors)

**Sync engine (per account, one Swift actor):**

1. Launch: draw from the store first. Then one JMAP request with `Email/changes`, `Mailbox/changes`, `Thread/changes` from the stored states, back-referenced `Email/get` for created and updated ids (summary properties only). A full window resync only when the server answers `cannotCalculateChanges`.
2. First sign-in: one request with `Mailbox/get`, `Identity/get` and an `Email/query` + `Email/get` pair per role and folder (all in the same request, up to 32 calls), newest first. Never a serial folder walk.
3. Live: the realtime socket says "something changed" (with the new state), the engine runs step 1. No polling while connected; a slow fallback poll (5 minutes) only while the socket is down.
4. Bodies, in priority order: the open conversation, its neighbours (previous and next in the list, as Mailflare does), the first screen of every inbox, then the rest of the offline window at low priority, 50 per request.
5. Backfill: older summaries and bodies into the offline window (default: everything from the last 90 days or the newest 5,000 per mailbox, whichever is larger; a setting), paused on battery below 20 % and on Low Power Mode.
6. Server search for what is outside the window; results are stored like any other summary.

**Actions:** apply to the store and append to `outbox` in one transaction; the row changes in the same frame. The outbox replays in order, coalescing (read then unread cancels out). A sync never overwrites a field that has a pending action and never brings back a row deleted locally (Mailflare's rules, which are right). Undo is the inverse action; if the original is still in the outbox it is simply dropped. `⌘Z` drives the same undo through `UndoManager`, alongside the toast.

**Rendering:** Kite already stores sanitized HTML. The reader still treats it as hostile: a small pool of pre-warmed `WKWebView`s with JavaScript off, a non-persistent data store, `loadHTMLString(_:baseURL: nil)`, and a `WKContentRuleList` that blocks every remote load. "Load images" switches to a rule list that allows only Kite's own remote-image proxy (`/api/remote-images`, which hides the reader's IP), fetched with the app token. Plain-text mail (and the text part when the HTML is trivial) is drawn natively without a web view at all. Links open in the browser after a hover preview of the real target. Attachments open with Quick Look; risky types (the `attachment-risk.ts` rules) get the same warning as the web reader.

**Search:** keystrokes query FTS5 at once (no debounce); the server query (`Email/query` with `text`, or `/api/v1/messages?mode=hybrid` for search by meaning) starts after 250 ms idle and merges in. The web's Gmail-style operators (`from:`, `has:attachment`, `is:unread`, ...) are parsed in Swift into FTS5 plus column filters, mirroring `src/lib/search/query-utils.ts`.

---

## 4. The glass design on macOS

The design system (`DESIGN.md`) is about depth: a sky behind, three sheets at three depths, a lit edge and one tinted shadow. macOS has the pieces natively; the job is to map them rather than imitate CSS.

| Design | macOS implementation |
|---|---|
| Sky (gradient, two drifting fields, isobars, the kite) | The window's own background: a `CAGradientLayer`, two radial `CAGradientLayer` fields and the isobars as `CAShapeLayer`s, animated by Core Animation on the render server (no main-thread work). Paused when the window is occluded (`NSWindow.occlusionState`), in Low Power Mode, and under Reduce Motion. We draw the sky ourselves instead of showing the desktop through the window, because the design's contrast depends on a known background |
| Rail, smoked, far | Sidebar sheet: `NSVisualEffectView` (blending within window) tinted to `glass-rail`; on macOS 26 the sidebar's own Liquid Glass with a dark tint. Traffic lights sit on it, title bar hidden (`fullSizeContentView`) |
| List and lanes, frosted, middle | Within-window material (SwiftUI `.regularMaterial` or `NSVisualEffectView`) plus a white tint layer at the `glass-list` opacity |
| Reader, bright, near | Near-opaque (`glass-reader`, 0.9): legibility first, and an almost opaque layer is cheap to composite |
| Reader, clear, nothing open | Thin material or none, the inner glow and the hint card; frosts over in 350 ms when a message opens (`DESIGN.md`, "Clear Until Opened") |
| Compose sheet, help, toast (above) | Floating panels with Liquid Glass (`glassEffect`) on macOS 26, the `glass-float` and `glass-toast` tones otherwise |
| Lit edge and tinted shadow | A 1 px inner stroke (`edge`), a lit top line, and a `CALayer` shadow in `shade` with the design's offset and negative spread approximated by a shadow path |
| Gap (0.75 rem), radii (1.125 rem panes, 0.625 rem controls) | 12 pt gap, 18 pt and 10 pt continuous corners |
| Fira Sans and Fira Sans Condensed, tabular figures | Bundled (OFL 1.1), `.monospacedDigit()` / font features for counts, times and sizes; menus and system dialogs stay in the system font |
| Read mark (disc filled by unread share, in eighths) | A small Core Graphics view driven by `conversation.unread_count / message_count` |
| Mailbox swatch on every row | Same rule ("Mailbox Always Visible"); colours from the account's label colours |
| Reduce Transparency, Increase Contrast | Solid fills from the design's fallbacks (rail 0.92, list 0.96, reader 0.98), stronger edges |

Apple's guidance keeps Liquid Glass for the navigation and control layer floating above content, not for content itself. That fits the design: the rail, toolbar, compose and toasts take Liquid Glass; the list and the reader are content and use quieter frosted materials. Liquid Glass references: https://developer.apple.com/documentation/swiftui/view/glasseffect(_:in:) and https://developer.apple.com/documentation/appkit/nsvisualeffectview

**Layouts.** List view (rail, list, reader) is the default; Side by side (lanes) is one `NSTableView` per mailbox in a horizontal scroller with snap, each with its own count head, the reader as a narrower right column. Window widths follow the POC's thresholds (`HANDOFF.md`): under 1200 pt the lanes give way to the reader when a message opens; under 900 pt the rail collapses to a toggle (`⌃⌘S`, the Mac sidebar convention). Lanes need per-mailbox counts by folder, which `docs/kite-inbox/PLAN.md` section 3 already lists as a small backend change.

**Dark mode.** The POC has no dark theme and Kite defaults to dark. The Mac app follows the system appearance, so the "night" variant proposed in `docs/kite-inbox/PLAN.md` 2.3 (sky without the warm coral, deep indigo to violet; sheets as dark smoked glass; on-dark text) must be designed before the MVP ships. HTML mail keeps its own light card in dark mode by default, with an optional "adapt colours" that inverts only simple mail; Mailflare's issue #9 shows that forcing it on all mail goes wrong.

**Keyboard.** Single keys identical to the web, active only when focus is in the list or reader (the `useHotkeys` rule: never in text fields, menus or the composer), plus the Mac chords people expect, all listed in the menu bar so they are discoverable and remappable in System Settings:

| Action | Web key (same in the app) | Mac chord |
|---|---|---|
| Next / previous | J / K, ↓ / ↑ | |
| Open / back to list | O or Enter / U or Esc | |
| Archive | E or Y | ⌃⌘A |
| Trash | # | ⌘⌫ |
| Report spam | ! | ⇧⌘J |
| Star | S (added by the glass plan) | ⇧⌘L |
| Mark read / unread | ⇧I / ⇧U (added by the glass plan) | ⇧⌘U |
| Select | X, ⇧↓ / ⇧↑ to extend | ⌘-click, ⇧-click |
| Reply / reply all / forward | R / A / F | ⌘R / ⇧⌘R / ⇧⌘F |
| Compose | C | ⌘N |
| Search | / | ⌘F (folder), ⌥⌘F (everywhere) |
| Switch view (List, Side by side) | V | ⌘1 / ⌘2 |
| Neighbouring lane | ← / → | |
| Go to Inbox, Starred, ... | G then I, S, ... (`CORE_SHORTCUTS`) | ⌘⇧I etc. |
| Kite AI | . | |
| Command palette | ⌘K | ⌘K |
| Shortcuts sheet | ? | ⌘/ |
| Undo | toast Undo | ⌘Z |
| Send | | ⌘↩ |

The POC's own keys differ in one place: there `U` toggles read, while Kite keeps Gmail's `u` for back to list; the approved web plan (`docs/kite-inbox/PLAN.md` question 9) keeps Kite's keys and adds `s`, `v`, `⇧I`/`⇧U` and Left/Right in lanes, and the app follows that. The exact web bindings come from `CORE_SHORTCUTS` (`src/lib/modules/core-commands.ts`), `listShortcuts` (`message-list-keyboard-utils.ts`), `messageShortcuts` (`message-actions/message-shortcuts.ts`) and `readerNavigationShortcuts`; the app keeps a copy in one Swift table and a unit test that compares it with a JSON export of the web builders, so they never drift.

**Mac extras that cost little and feel native:** Dock badge and notifications (with Reply and Archive actions), Quick Look for attachments, drag a message out as `.eml`, drag files into compose, Services and Share, Spotlight indexing of stored mail (Core Spotlight, opt-in), Handoff between the web app and the Mac app for the open conversation, Focus filters per mailbox, App Intents for Shortcuts ("new mail from …"), a menu bar extra with unread counts (later).

---

## 5. Distribution

- **Direct download first.** Developer ID Application certificate (Apple Developer Program, team account), hardened runtime, App Sandbox on (network client, user-selected files, Downloads), notarized with `notarytool` and stapled, shipped as a DMG and as a zip for updates. https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution
- **Sparkle 2 for updates**: EdDSA-signed appcast, delta updates, works sandboxed through its XPC installer, no system profiling (keeps `docs/privacy.md` honest). Appcast and archives on GitHub Releases (or an R2 bucket behind a custom domain). https://sparkle-project.org/documentation/
- **Homebrew cask** once releases are stable.
- **CI:** GitHub Actions on `macos-latest` in the app's repository: build, unit tests, UI smoke test against a seeded Kite dev server, then sign, notarize and publish the appcast on a tag. Secrets: the Developer ID certificate, a notary API key, the Sparkle private key.
- **App Store later, maybe.** The sandboxed build is App Store-shaped already. Two things to settle first: the AGPL and Apple's terms are widely considered incompatible for code with outside contributors (the FSF's position: https://www.fsf.org/news/2010-05-app-store-compliance); dual-licensing is only possible if the project holds the rights to every contribution. And review latency slows urgent fixes. Direct distribution avoids both.
- **Accounts and installs.** Onboarding asks for "Your Kite address" (for example `mail.example.com`). The app fetches `/.well-known/oauth-authorization-server`, `/.well-known/jmap` and `/api/version` to confirm it is Kite and that the server has the app features (by capability, not version number, since a deploy can run ahead of its migrations), registers itself as an OAuth client on that server (dynamic registration), and opens the sign-in page in `ASWebAuthenticationSession` (shared cookies, so an existing browser session or passkey just works). Each account is a server URL plus a user; several users on one server and several servers are all just accounts. Tokens live in the Keychain, keyed by server and user. Removing an account revokes its grant on the server and deletes its rows.
- **Server compatibility.** When a server lacks a capability the app needs, the app says so in plain words ("This Kite needs an update before the Mac app can sync. Ask your admin to deploy the latest version.") and falls back where it can (for example, window resync without `Email/changes`).

---

## 6. Phased plan

### 6.1 Backend PRs in Kite first

Each is a normal Kite PR with a `changelog.d` fragment, tests and docs. B1 to B3 block the MVP; B4 and B5 can land during it.

| PR | What | Notes |
|---|---|---|
| **B1. Sign-in for apps** | Generalize the OAuth server in `src/lib/mcp/oauth/` to a second resource (the app: JMAP plus a listed set of REST routes); allow RFC 8252 private-use redirect schemes in reverse-domain form for native clients; app scopes (read, organize, send, notes); grants shown as "Apps and devices" in Settings with last use and Revoke; audit rows; revoke with the user's sessions on password change (`endAccessStatements`) | Reuses PKCE, refresh rotation and reuse detection that already exist. Decide the `connectedAccounts` send-as rule for app tokens (2.2 item 6). Add a `requireSessionOrAppUser` guard for the REST routes the app needs, and extend `tests/route-auth.test.mjs` |
| **B2. Change log and `/changes`** | Migration with a `mail_changes` table (sequence, mailbox, object type, id, thread, change) and triggers on `messages`, `folders`, `mailboxes`, `mailbox_access`, plus a pruning floor (keep 30 days, prune on the daily cron); `Email/changes`, `Mailbox/changes`, `Thread/changes`, `Identity/changes`; states become sequence numbers with an install epoch so a restore forces a clean resync; internal table (not backed up) | Port upstream Mailflare #154 with attribution in `NOTICE`. Measure the trigger cost on delivery and bulk moves; D1's 100-parameter limit applies to `/changes` fetches (`queryInChunks`). Works for third-party JMAP clients too |
| **B3. Kite JMAP capability** | A vendor capability with extra Email properties (`kite:snoozedUntil`, `kite:screener`, `kite:authWarning` from `deriveSenderAuthWarning`, `kite:risk` for attachments, conversation notes count) and settable snooze; Mailbox colour; a Screener queue the token can read and act on (approve/deny) | Screener mail must stay out of ordinary queries; it gets its own filter. Keep it small: everything else goes through REST with the app token |
| **B4. Realtime for tokens** | `/api/realtime` accepts an app token (no Origin check for bearer clients) and sends `StateChange` with the new states; the JMAP EventSource is fed by the hub instead of polling the database every `ping` seconds | The Durable Object already hibernates, so idle Mac apps cost almost nothing |
| **B5. Undo send for apps** | RFC 8621 delayed submission (`sendAt`, `undoStatus: pending`, cancel) mapped onto Kite's existing undo-send queue, or the app token allowed on `/api/send` and `/api/send/undo` | Pick one; the JMAP route is cleaner for later third-party clients |
| B6 (with iOS) | Native push through a relay Worker run by the project (`APNS_RELAY_URL` idea from upstream), opt-in per install, preview encrypted end to end | Not needed for the Mac MVP |

### 6.2 The app

| Phase | Scope | Exit criterion |
|---|---|---|
| **0. Spike (2 weeks)** | Xcode project and `KiteKit` package; GRDB schema; sync against `npm run dev` with an API key over today's JMAP (window resync); `NSTableView` list over 100,000 generated rows; pooled `WKWebView` reader; a launch and scroll benchmark in CI | The budgets in section 3 met on the generated data. Decision gate: confirm native |
| **1. MVP: read, triage, compose (10 to 12 weeks)** | OAuth sign-in (B1), several accounts and installs; delta sync and live updates (B2, B4); List view in light glass and night glass; conversations with the read mark; archive, trash, read, star, move, snooze, spam with optimistic updates, toast and ⌘Z undo; compose, reply, forward with drafts, attachments and undo send (B5); notifications and Dock badge; offline reading of the stored window; the web's single-key shortcuts; Sparkle, signing and notarization | Daily use by the team for two weeks without falling back to the web for mail |
| **2. Search, offline, Kite features (6 to 8 weeks)** | FTS5 search with the web's operators, server and by-meaning fallback; offline depth settings and the full offline outbox (send queued offline); Screener, phishing and unverified-sender warnings, mailing-list unsubscribe (B3); conversation notes; summaries and translation through the server (no AI keys in the app); remote image proxy; Quick Look; drag and drop | Search under 30 ms per keystroke at 100k messages; a day offline loses nothing |
| **3. Lanes and polish (4 to 6 weeks)** | Side by side lanes with per-lane counts and search; command palette; Spotlight, Handoff, App Intents, menu bar extra; accessibility audit (VoiceOver rotor for rows, the read mark's text equivalent from `DESIGN.md`); localisation (English and Dutch, as the web) | Public release; Homebrew cask |
| Later | iOS and iPadOS on the same `KiteKit` (B6 for push); App Store if the licence question is settled | |

Estimates are rough, for one experienced macOS developer working with agents, and assume B1 to B5 are done by the Kite side in parallel (about 3 to 5 weeks of backend work in total).

---

## 7. Open questions for Michiel

1. Native Swift or Tauri? Recommended: native Swift (SwiftUI with AppKit for the list and window), for launch, scroll and real glass materials.
2. Minimum macOS version? Recommended: macOS 26 Tahoe, for Liquid Glass and current SwiftUI without fallbacks; self-hosting developers run recent macOS.
3. Intel Macs? Recommended: ship a universal binary while macOS 26 is the minimum (Apple named Tahoe the last Intel release), drop Intel when the minimum moves up.
4. App Store or direct? Recommended: direct (Developer ID, notarized, Sparkle) first; revisit the App Store only after the AGPL question is settled.
5. Free or paid? Recommended: free and AGPL-3.0 like Kite, no license keys, which is a clear contrast with Mailflare Pro.
6. Which repository? Recommended: a new `midego1/kite-macos` repository (macOS CI, Xcode), with an API contract test in Kite so server changes cannot break the app silently.
7. Bundle identifier and product name? Recommended: keep "Kite" as the working name in the UI but fix the bundle id (for example `net.midego.kite.mac`) before the first signed build, since it cannot change later without losing settings and update continuity.
8. Sync protocol: JMAP or a Kite-specific sync endpoint? Recommended: JMAP plus a change log (port upstream #154) and a small Kite capability; it also improves Kite for every other JMAP client.
9. App sign-in: browser OAuth or password in the app (Mailflare's device keys)? Recommended: browser OAuth with PKCE reusing Kite's MCP OAuth server, so passkeys and TOTP work and the app never sees a password.
10. Push when the app is closed (APNs relay) in the MVP? Recommended: no; a live connection while the app runs is enough on the Mac; build the relay with iOS.
11. Shared core for iOS: Swift package or Rust like Mailflare? Recommended: a Swift package (`KiteKit`) from day one; no Rust core.
12. Support Gmail, Outlook and IMAP accounts directly like Mailflare? Recommended: no; Kite's connected accounts already bring them in on the server, and the app stays Kite-only and fast.
13. AI in the app? Recommended: only through the server's existing assistant, summaries and Write with Kite; no provider keys stored in the app.
14. Dark mode: design the night glass before the MVP? Recommended: yes, follow the system appearance; it should be the same night variant the web plan needs.
15. Font: Fira Sans or the system font? Recommended: Fira Sans and Fira Sans Condensed for app content as in the design, the system font for menus and system UI.
16. Default offline depth? Recommended: the last 90 days or the newest 5,000 messages per mailbox, whichever is larger, with bodies; attachments on demand; adjustable in Settings.
17. Send-as connected accounts from the app? Recommended: allow it for app tokens (the app is a composer), keep it refused for API keys, MCP and plain JMAP.
18. When to start? Recommended: backend B1 to B3 now in parallel with the web glass PRs, the Phase 0 spike at the same time, Phase 1 once B1 and B2 are merged.

---

## Sources

- Mailflare macOS app: https://github.com/hieunc229/mailflare-macos (README, `Mailflare/Store/AppUpdater.swift`, `Mailflare/Store/LicenseManager.swift`, `Mailflare/Views/MessageListView.swift`, `Mailflare/Views/ReaderView.swift`, `Mailflare/Mailflare.entitlements`, `changelog/1.8.md`)
- Mailflare macOS issues: #7 https://github.com/hieunc229/mailflare-macos/issues/7, #9 https://github.com/hieunc229/mailflare-macos/issues/9, #10 https://github.com/hieunc229/mailflare-macos/issues/10, #12 https://github.com/hieunc229/mailflare-macos/issues/12, #13 https://github.com/hieunc229/mailflare-macos/issues/13
- mailflare-core: https://github.com/hieunc229/mailflare-core
- Mailflare server, change log, device keys and push: https://github.com/hieunc229/mailflare (`drizzle/migrations/0064_add_jmap_changes_and_devices.sql`, `src/lib/auth/device-keys.ts`, `src/lib/push/native.ts`, `src/lib/push/relay.ts`), PR #154 commit https://github.com/hieunc229/mailflare/commit/c9137ca3b8
- Third-party listing (JMAP and clients claim, unverified): https://openalternative.co/mailflare
- JMAP: RFC 8620 https://www.rfc-editor.org/rfc/rfc8620, RFC 8621 https://www.rfc-editor.org/rfc/rfc8621
- OAuth for native apps: RFC 8252 https://www.rfc-editor.org/rfc/rfc8252, PKCE RFC 7636 https://www.rfc-editor.org/rfc/rfc7636
- GRDB: https://github.com/groue/GRDB.swift; SQLite FTS5: https://www.sqlite.org/fts5.html
- Apple: Liquid Glass in SwiftUI https://developer.apple.com/documentation/swiftui/view/glasseffect(_:in:), `NSVisualEffectView` https://developer.apple.com/documentation/appkit/nsvisualeffectview, `WKContentRuleList` https://developer.apple.com/documentation/webkit/wkcontentrulelist, `ASWebAuthenticationSession` https://developer.apple.com/documentation/authenticationservices/aswebauthenticationsession, notarization https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution
- Sparkle: https://sparkle-project.org/documentation/
- Tauri 2: https://v2.tauri.app/
- FSF on the App Store and GPL-family licences: https://www.fsf.org/news/2010-05-app-store-compliance
- Kite: this repository at `9d9e03e7` (files named in section 2), and `docs/kite-inbox/` on `origin/docs/kite-inbox-plan`
