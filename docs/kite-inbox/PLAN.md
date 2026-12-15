# Plan: the glass inbox in Kite

Status: approved, 7 December 2026 (all open questions decided, section 7). Nothing here is built yet. Source of the design: this folder (`HANDOFF.md`, `DESIGN.md`, `PRODUCT.md`, `.impeccable/design.json`, `kite-inbox-poc.html`). Screenshots of the POC at 1440, 1000, 800 and 390 px, both views, with and without a message open, are in `screenshots/` (`list-*.webp`, `lanes-*.webp`, `*-open.webp`).

We take over the design and the behaviour of the POC, not its code. Everything is rebuilt on Kite's stack: Next.js App Router on vinext, React, Tailwind v4, the shadcn/Radix primitives in `src/components/ui/`, the existing hooks and API routes.

## 1. What changes for the user

- **A new look for the mail views** (Inbox, Starred, Snoozed, Sent, Drafts, Archive, Spam, Trash, user folders, search): three sheets of glass in front of a dusk sky. A smoked rail on the left, a frosted list in the middle, a bright reader on the right. With nothing open, the reader is clear glass and the kite is visible behind it; opening a message frosts it.
- **List stays the default.** One list of conversations for the mailboxes in view, every row showing its mailbox as a coloured swatch and short name.
- **New: mailboxes side by side.** A List / Side by side switch in the list header (and the `V` key) turns the list into one lane per mailbox, each with its own count ("4 unread", "All read"). The reader becomes a narrower right column. The choice is remembered per account, like the reading layout.
- **A read mark instead of a dot.** A disc that fills by the unread share of the conversation (empty, partly, full).
- **Same features, restyled.** Screener approve/deny, phishing warning, mailing-list unsubscribe, snooze, drafts, undo for archive, trash and send, search, keyboard, phone layout: all exist today and keep working; they get the new look.
- **Opt-in first.** The new inbox ships behind a switch ("New inbox design (preview)") next to the current one, until it is complete and dark mode is done. Settings, Admin, Calendar, Drive and the other module pages keep their current look in this project.

## 2. Mapping the POC onto the existing code

### 2.1 Routes and state

| POC | Kite today | Plan |
|---|---|---|
| One page, `data-layout` list/lanes | Routes per folder under `src/app/(dashboard)/` (`inbox/`, `starred/`, `folders/[folderId]/`, ...), each `layout.tsx` wraps `MessageSplitLayout`, `page.tsx` renders `MessageFolderPage`, `[messageId]/page.tsx` the reader | **Keep the routes.** URLs, deep links, back button and every e2e that navigates keep working. The switch happens inside the shared components: `MessageSplitLayout` and `MessageFolderPage` render the glass variants when the design flag is on. |
| `localStorage inbox.layout`, `?view=lanes` | Layout preferences synced per account (`user_preferences`, `PATCH /api/settings/layout`, `layout-preferences-utils.ts` `WORD_CHOICES`, validated in `src/lib/preferences/layout-utils.ts`) | Two new word choices, **no migration** (the layout is JSON): `inboxDesign: "classic" \| "glass"` and `inboxView: "list" \| "lanes"`. Keep `?view=lanes` as a URL override for links and screenshots. |
| Rail mailbox entries filter the list (`aria-pressed`) | `MailboxProvider`: `selectedMailbox`, `allMailboxes`, `hiddenMailboxIds`, derived `viewMailboxes` and `mailboxScope`; server `resolveMailboxScope` | Reuse as is. Rail mailbox = `setSelectedMailbox` + `setAllMailboxes(false)`; "All mailboxes" = `setAllMailboxes(true)`. Lanes = `viewMailboxes` (the All mailboxes filter applies). |
| Sample threads, counts | `useMessages(folder, scope)` (`group=thread` gives `threadCount`, `threadUnread`, `threadMessageIds`), `useMessageCounts`, realtime via the Durable Object, `useMessagePolling` | Reuse. Lanes call `useMessages` once per mailbox. Lane counts need a small backend change (section 3). |
| Shortcuts in `app.js` | `useHotkeys` (only key logic), `CORE_SHORTCUTS`, `listShortcuts`, `messageShortcuts`, `readerNavigationShortcuts`; the `?` sheet is built from those builders | Add bindings to the builders, never a second listener: `v` (view), Left/Right between lanes through `logicalArrowKey` (RTL), `s` (star). **Conflict:** POC `U` = toggle read, Kite `u` = back to list (Gmail). Recommendation: keep `u`, use `Shift+U` / `Shift+I` for unread/read as Gmail does (question 9). |
| Help dialog with read-mark legend | `?` cheat sheet (`shortcuts/mail-key-hints-utils.ts`) | Restyle; add the legend of four read marks. |
| Roving tabindex over rows | `useMessageListKeyboard` (j/k, x, Shift+arrows extend selection) | Add roving tabindex in the glass list (one Tab stop), keep every existing key. |

### 2.2 Components: replaced, reused, added

New code lives in `src/components/glass/` (shell, sky, sheets) and `src/components/messages/glass-*` (list, row, lanes, reader frame), with the repo's sibling `*-utils.ts` / `*-types.d.ts` split.

| Area | Reused unchanged (logic) | Restyled through tokens/props | New |
|---|---|---|---|
| Shell | `SidebarFrame`, `SidebarPanels` (resizable), `SidebarAside` sheet on phones, `DashboardNotices`, assistant dock | `dashboard-shell.tsx` gets a `glass` branch: sky behind, `gap` around and between sheets | `SkyBackdrop` (gradient, two drifting fields, isobars, pressure figures, the kite on its line using `KiteGlyph`), `GlassSheet` (depth: far/middle/near/clear/float) |
| Rail | `dashboard-nav.tsx` links and counts, `sidebar-mailbox-switcher`, `sidebar-accounts`, user folders, module nav (`useModuleSidebarLinks`), For you, footer with source link (AGPL) | Smoked glass, on-dark text, current folder as the bright pill, mailbox as filter pill | `RailMailboxList` with swatches and per-mailbox counts (`mailboxes[]` in `/api/messages/counts`; Inbox unread per mailbox needs the PR 8 breakdown) |
| List | `useMessageListRow`, `message-row-parts`, bulk selection and toolbar, select-all, pager (25/page, cursors), chips, sections, `UpdateNoticeRow`, screener row controls, swipe and long press on touch | Header: title, counts line, search, refresh | `GlassMessageRow` (two-line, wide one-line via container query `list ≥ 44rem`, stacked lane variant), `ReadMark` (+ pure `readMarkShare` in eighths, unit tested), `ViewSwitch` (on the existing `segmented-control.tsx`), skeleton rows |
| Lanes | `useMessages`, search context, realtime | — | `MailboxLanes`, `LaneHead`, per-lane empty/loading/search line, horizontal scroll-snap, "Load more" per lane |
| Reader | `conversation-thread`, `email-html-frame` (sandboxed, CSP), `reader-thread-header`, `message-actions`, `snooze-picker`, `sender-auth-warning`, `mailing-list-notice`, screener actions, translation bar, summary card, conversation notes band, suggestion cards, one-time code chip, attachments with risk notice, remote images, send-state banner | Frosted/clear states (350 ms), toolbar with labelled tools collapsing to icons (`reader` container queries), notices in the POC's neutral/warning style, collapsed earlier messages | `ReaderGlass` wrapper, empty state (clear glass + hint card) |
| Compose | `RichTextEditor`, `compose-form`, signatures, undo send (0–30 s setting, `undo-send-utils.ts`), Write with Kite, attachments | Floating sheet on `glass-float`, field rows with indigo underline on focus, To-field error strip | — |
| Toasts | `react-hot-toast`, `undo-toast.tsx`, `progress-toast.tsx` | Smoked glass (`glass-toast`) under the flag | — |
| Phone | `useIsMobile`, `mobile-tab-bar`, `mobile-compose-fab`, fold posture | One sheet at a time; reader actions in a bottom bar | Lane swipe (86% wide, mandatory snap) |

The two older UI branches (see 2.7) are already in `main`; nothing has to be ported from them.

### 2.3 Design tokens on Tailwind v4

- Kite has three styles switched by `data-style` on `<html>` (`kite`, `lavender`, `classic`) and light/dark through `.dark` (`themeBootstrapScript`, default theme **dark**). Components use Tailwind's `blue-*` palette, which `globals.css` remaps per style (AGENTS.md).
- The glass design is **not a fourth palette**: it changes structure (sheets, gaps, sky, lanes) as well as colour. Plan: a separate attribute `data-inbox="glass"` set on `<html>` by the bootstrap script (no flash), and a new stylesheet `src/app/glass.css` imported from `globals.css` with every rule scoped to `:root[data-inbox="glass"]`.
- Tokens become CSS custom properties under that scope with the names from `DESIGN.md` (`--ink`, `--ink-2`, `--indigo`, `--glass-rail`, `--glass-list`, `--glass-reader`, `--glass-clear`, `--edge`, `--hair`, `--shade`, `--sky-1..7`, `--r-pane`, `--r-ctl`, `--gap`, `--ease`, `--blur`), exposed to Tailwind with `@theme inline` as `bg-glass-list`, `text-ink`, `rounded-pane`, ... so components use utilities, not raw values. OKLCH stays the source format (Tailwind v4 is OKLCH-native).
- Mailbox swatches use the existing `LABEL_COLORS` palette and the user's own choice (`kite-label-colors`); its contrast test (`tests/label-colors.test.mjs`) gets the glass backgrounds added. The POC's three hues (sepia, teal, violet) are close to `amber`, `teal` and `purple`.
- Inside the glass scope the existing `blue-*` remap is pointed at the glass ink/indigo values, so the reused parts (thread, notices, composer) pick up the new colours without being rewritten.
- **Dark theme:** the POC did not design one, and dark is Kite's default. Proposal: a "night" variant of the same system (sky without the warm coral, deep indigo to violet; sheets as dark smoked glass at stepped opacity; `on-dark` text everywhere; HTML mail keeps its own white card as today). Designed and shown as screenshots before it ships (PR 3). PR 3 lands before the preview switch appears in Settings (PR 5), so forcing light inside the mail views only ever applies to the development route `?inbox=glass` during PRs 1 and 2 (question 3).
- RTL: everything is logical CSS (`tests/logical-css.test.mjs`); the sky gradient and the kite mirror with `dir`, lanes keep mailbox order in reading direction.

### 2.4 Fonts

- Today: Geist (Kite style), Manrope (Kite classic), Inter, system, OpenDyslexic, chosen by Settings → Appearance → Font (`FONT_PREFERENCE`, default "Match style"). `next/font/google` for the bundled ones, `public/fonts/opendyslexic/` self-hosted for the other.
- Proposal: Fira Sans (400, 500, 700) and Fira Sans Condensed (500, 700) **self-hosted** under `public/fonts/fira-sans/` like OpenDyslexic (no Google request, works with the strict CSP and on Node; OFL 1.1 noted in `NOTICE`). With `data-inbox="glass"`, "Match style" resolves to Fira Sans; an explicit Font choice (including the dyslexia-friendly one) still wins. Preload only 400 latin.
- The POC ships latin-only subsets. Kite has Dutch (latin) and Arabic (Fira has no Arabic glyphs, falls back to the system Arabic font) and mail in any script. Add latin-ext; leave Arabic to the fallback stack. Condensed is used only for counts, tags, lane heads and key caps (question 4).

### 2.5 Glass, blur and performance

`backdrop-filter: blur(28px) saturate(1.6)` over an animated background is the main cost: every frame the sky moves, the browser re-blurs everything above it. With the rail, list, 3–4 lanes and the reader that is up to six large blurred layers.

- Ambient motion (fields drifting over 46/58 s, isobars over 80 s, kite sway) runs only on `transform`/`opacity` on its own layers, pauses when the tab is hidden and after a minute without input, and is off under `prefers-reduced-motion`. A setting "Animate the sky" defaults to on for desktop, off on phones and on battery-saving signals where available.
- `prefers-reduced-transparency: reduce` and missing `backdrop-filter` support fall back to the POC's near-opaque fills (0.92/0.96/0.98).
- Lanes: blur on the lanes container, not on every lane, if profiling shows it matters.
- Budget: CI's bundle budget is 15 KB gzip of client JS per PR. The sky is CSS plus one inline SVG; lanes are a lazily loaded chunk. Fonts are static assets and do not count, but they cost first paint: about 90 KB for five woff2 files, only 400 preloaded.
- Measure before turning it on by default: a Playwright trace (CPU at idle with the sky animating, scroll FPS in a 25-row list, time to open a message) on a mid-range laptop and a phone profile, against the classic inbox.

### 2.6 Breakpoints

The POC uses 700/900/1200 px. Kite uses 768 (phone, `useIsMobile`, mobile tab bar, fold posture), 1024 (wide reading pane) and Tailwind `md`/`lg`. Two "phone" definitions in one app would break the tab bar and the fold logic, so: **page-level breakpoints follow Kite** (phone < 768, drawer rail 768–1023, three sheets from 1024; lanes with the reader beside them from 1200), and **sheets use the POC's container queries** (`list` 44rem/26rem, `reader` 38.4/32/27rem) as designed.

### 2.7 The unmerged branches

- `origin/feat/inbox-restyle-primitives` (last commit 26 Oct 2026): shadcn/Radix Select, Checkbox, Switch, Tooltip, Separator, Tabs. **Already merged** as #116 (squash); main has since moved on (#428 finished the Radix migration). 365 commits behind main.
- `origin/feat/inbox-zero-look` (27 Oct 2026): the Zero look (neutral zinc, dark first, list chips, reader sections, inline reply). **Already merged** as #128 (with #120 three-pane inbox); its later restyles shipped in #160, #163, #170, #174. 357 commits behind main.
- Nothing reusable that main does not already have; rebasing either would only revert later work. Both remote branches were deleted on 7 December 2026 (question 6). The lesson for this project: long-lived UI branches went stale within weeks, which argues for small PRs to `main` behind a flag.

### 2.8 Known flaws in the POC: do not copy them

The POC files stay as handed over (a reference, not code to port). Review of PR 0 found these flaws in the prototype; the implementation must get them right, and the PR named after each one checks it:

- **One Tab stop per list** (`HANDOFF.md` claims it, but the cursor row's star is a second stop): the star is reached by `s` and by arrow keys inside the row, not by Tab (PR 5).
- **Skip link** must target the visible collection: the list in List view, the lanes in Side by side (PR 5, PR 9).
- **Reader scroll position** is kept when the open conversation re-renders (star, read toggle, expanding an earlier message) and reset only when another conversation opens (PR 6).
- **Reply on sent mail and drafts:** the POC hides Reply on outgoing-only conversations and `r` then throws. Kite replies to a sent message by addressing its original recipients again (`getReplyRecipients` in `src/components/message-actions/utils.ts`), and keeps that; `r` on a draft opens the draft in the composer (PR 6).
- **Removing the open draft** (discard or send) returns a phone to the list instead of an empty reader (PR 6, PR 7).
- **A second "New message"** never throws away a composition in progress: the glass sheet keeps Kite's draft saving and asks or reuses the open composer (PR 7).
- **Undo send belongs to its send:** another toast must not remove the Undo of a send still in its delay; check Kite's undo-send toast for the same case and add an e2e for two sends in a row (PR 7).
- **A queued send and its draft:** editing the draft during the undo delay must not lose the newer text or remove the wrong conversation; the glass sheet reuses Kite's draft and send queue, and PR 7 adds an e2e for editing a draft during the delay.
- **Compose in short viewports** (a phone in landscape, 844×390): the fields scroll and Send stays visible (PR 7).
- **Note, renaming:** the standalone `kite-inbox-poc.html` has its own inline `BRAND`; in Kite the name comes from `appName` (branding), so this does not carry over.
- **Interface languages:** `PRODUCT.md` says "English only"; Kite ships English and Dutch, with Arabic as an opt-in draft (`docs/translations.md`). Every new string needs both catalogs (nl, ar), checked by `tests/i18n.test.mjs` in every PR that adds strings, from PR 5 on (PR 5, PR 6, PR 7, PR 9).

## 3. Gaps: POC behaviour versus what the backend supports

| POC behaviour | Status | Notes |
|---|---|---|
| Per-mailbox counts in lane heads ("N unread", "All read", "N drafts", "N sent") | **Small backend change** | `/api/messages/counts` already returns `mailboxes[]` with `total`, `unread` (all folders) and `inbox` (Inbox total) per mailbox, from one query grouped by `mailbox_id`. Lanes need the count per mailbox *per folder* (unread in this folder, drafts, sent). Add a `folders` breakdown to each `mailboxes[]` entry in `buildMessageCounts` (additive, same query, no extra D1 cost) plus a unit test. Fallback without it: one counts request per lane. |
| Partly-read disc (share of unread) | **Exists** | `threadCount` and `threadUnread` per row with `group=thread`. Without conversation view a row is one message (read or unread). |
| Screener: first mail from a new sender, Approve/Deny | **Exists** | Screener (migration 0068), `screener-row-controls.tsx`, approve/deny in `src/lib/screener/`. Restyle into the POC notice. |
| Phishing warning | **Exists** | `deriveSenderAuthWarning`, "Unverified sender" badge, phishing suggestion kind, Report phishing with Undo. Restyle. |
| Mailing list with Unsubscribe | **Exists** | `mailing-list-notice.tsx`, `one-click-unsubscribe.ts`. Restyle. |
| Snooze | **Exists** (with a time picker) | POC snoozes to tomorrow 09:00 only; keep Kite's picker, offer "Tomorrow 09:00" first. Snoozed notice "Move to Inbox now": unsnooze exists in row actions. |
| Undo for archive and trash | **Exists** | `undo-toast.tsx`, `restoreMessages`. |
| Undo for snooze | **Small frontend change** | Not in `describeUndoableMove` today; check that the restore state carries `snoozedUntil`, otherwise a small server change. |
| Undo send (5 s) | **Exists** | Configurable 0/5/10/20/30 s. |
| Draft notice "Continue writing" | **Exists** | Opening a draft opens the composer. |
| "Checked 10:05" and a refresh button | **Small frontend change** | Time of the last successful list fetch; refresh = refetch list and counts. Mail arrives by push, so the label is about the view, not a mail server poll. |
| Mailbox swatch on every row | **Exists** | Mailbox label and colours (`message-mailbox-label.tsx`, `LABEL_COLORS`). |
| Position counter "1 of 20", previous/next | **Exists** | `message-detail-navigation`. |
| Search per lane | **Exists** | Same `q` per mailbox request. Semantic search per lane works the same way. |
| Address validation in compose | **Exists** | Recipient parsing and server checks; restyle the error strip. |
| Lanes for more than 4 mailboxes | **Out of scope** for design | Not drawn. Plan: horizontal scroll with snap; revisit after use. |
| Bulk selection | Exists in Kite, **not designed** | Keep current behaviour (x, checkboxes on hover/selection, bulk toolbar) restyled as glass buttons; in lanes, selection stays within one lane. |
| User folders, module nav (Calendar, Drive, Money Watch, For you, Activity, Kite AI, Settings, Admin), connected accounts | Exist, **not designed** | Fit into the rail below Mailboxes as quieter sections; needs a quick design pass (question 10). |
| Command center in the empty reader (counts, For you card, migrations card, admin health) | Exists, **conflicts** with "the empty reader holds one hint card" | e2e specs 19 and 99 look for the "Database updates" region there. Proposal in question 8. |
| AI parts on rows and reader (line summaries, suggestion badges, summaries, translation, notes) | Exist, **not designed** | Keep, in the POC's row and notice vocabulary. |
| Dark theme | **Not designed** | Section 2.3 and question 3. |

## 4. Feature flag and rollout

Recommended: **a per-account layout preference, opt-in, on `main`**, not a long-lived branch and not a fourth style.

1. `inboxDesign: "classic" | "glass"` in the account layout JSON (no migration; `layout-utils.ts` validates it; cached in `localStorage` like the other layout choices; follows the account to every browser). Default `classic`.
2. A bootstrap step sets `data-inbox="glass"` on `<html>` before first paint, so there is no flash between designs.
3. Until the list view is usable (PR 5) the only way in is `?inbox=glass` (sets the preference for this browser), for development and screenshots. From PR 5 on, Settings → Appearance and the account menu show "New inbox design (preview)", with a changelog fragment and screenshot.
4. An install-wide default for admins (Admin → General: "Default inbox design for new accounts") once dark mode is done (PR 10), so an owner can turn it on for their team.
5. Make glass the default when Michiel signs off; keep "Classic inbox" for at least two releases with an "Old design" switch, then remove the classic mail views in a separate PR (with the e2e specs that only cover the classic look).

Why not a fourth `data-style`: styles are colour remaps over the same structure and a user can pick any of them; the glass design changes layout, so it would have to special-case structure on a palette attribute, and dark/light would multiply with three palettes. Why not a branch: section 2.7.

## 5. Phased delivery (small PRs to `main`, in order)

Every PR: `npm run check`, `npm run build`, `npm run build:node`, the e2e specs it touches plus new ones, `npm run format:check`, bundle budget within 15 KB (or an allowance file with a reason), screenshots in the PR body, a changelog fragment only from PR 5 on (earlier ones are invisible: `no-changelog`). "Screenshots" means a capture in `scripts/screenshots/inbox-glass.capture.ts` against the seeded e2e server at 1440/1024/800/390, light (and dark from PR 3), list and lanes; they are attached to the PR, not pixel-diffed (question 11).

| # | PR | Contents | Acceptance checks |
|---|---|---|---|
| 0 | `docs/kite-inbox-plan` (this) | POC, design docs, screenshots, plan | Docs only; POC files excluded from Prettier and ESLint |
| 1 | Flag and tokens | `inboxDesign` and `inboxView` preferences (validator, storage keys, `?inbox=glass`, `?view=lanes`), bootstrap attribute, `glass.css` tokens, `@theme inline` names, Fira Sans self-hosted with NOTICE entry and "Match style" mapping | Unit: preference validation and storage round trip, bootstrap sets the attribute. e2e: `?inbox=glass` sets `data-inbox` before hydration, classic unchanged without it. `tests/logical-css.test.mjs` passes |
| 2 | Sky and glass sheets | `SkyBackdrop`, `GlassSheet` depths, reduced motion and reduced transparency fallbacks, pause when hidden/idle, `--gap` layout of the dashboard shell under the flag (rail, list and reader still the classic content) | e2e: reduced motion has no running animations (`document.getAnimations()`), the sky is `aria-hidden`, no console errors (CSP). Perf trace recorded in the PR |
| 3 | Dark ("night") variant | Night sky and dark glass tokens, contrast checks for ink on every glass tone in both themes (unit test over the token values, AA for text, 3:1 for swatches and marks) | Unit contrast test. Screenshots light/dark for sign-off by Michiel before PR 5 |
| 4 | Rail | Smoked rail: New message, folders (current = bright pill, `aria-current`), Mailboxes with swatches and counts (`aria-pressed`), user folders, module links, accounts, footer; drawer below 1024 with scrim, Esc and focus return | e2e: folder and mailbox filtering, drawer open/close by keyboard, counts match the API (rail shows per-mailbox Inbox unread once PR 8 lands; PR 8 may go first). a11y: Tab order, visible focus, `aria-current`/`aria-pressed` |
| 5 | List view | Glass list header (title, counts line, search, refresh, view switch with lanes disabled), `GlassMessageRow` (two-line, wide one-line, read mark, mailbox tag, star, flags), skeleton, empty states, bulk selection and pager restyled, roving tabindex. Settings switch "New inbox design (preview)" + changelog fragment + screenshot | Unit: `readMarkShare` (eighths, clamped 1–7 when partly read), mark labels. e2e: j/k/Enter/x/e/#/s, one Tab stop in the list, star and read toggles, mailbox tag on every row, bulk actions, pager, phone list. Existing inbox specs pass with the flag off and the core ones (03, 05, 11, 12, 54, 55, 56) are run with it on. Plus the 2.8 items for this PR |
| 6 | Reader | Clear/frosted states, toolbar collapsing by container width, thread header with swatch and address, notices (screener, phishing, mailing list, snoozed, draft) in the POC style, collapsed earlier messages, reply row, phone bottom bar; empty reader per question 8 | e2e: open/close frosts and clears (class or state attribute, not pixels), notices' actions work (approve, deny, unsubscribe, move to inbox now), phishing warning text, previous/next and counter, Esc. Screenshots all widths. Plus the 2.8 items for this PR |
| 7 | Compose, toasts, help | Glass compose sheet around the existing editor, To-field error strip, smoked toasts with Undo (add snooze undo), help dialog with read-mark legend and the new keys | e2e: send with undo, discard keeps a draft on close, address error, snooze undo, `?` lists `v`, `s`. i18n catalogs (nl, ar) for every new string. Plus the 2.8 items for this PR |
| 8 | Per-mailbox counts | Per-folder breakdown in each `mailboxes[]` entry of `/api/messages/counts` (`buildMessageCounts`), client helper for lane heads and rail | Unit: grouping per mailbox, drafts only the user's own, scope check (404 for a mailbox not accessible) |
| 9 | Side by side | `MailboxLanes` (lazy chunk), one query per lane, lane heads with counts, stacked rows, per-lane loading/empty/search, `v` toggle and persistence, Left/Right between lanes (mirrored in RTL), choosing one mailbox in the rail returns to the list, lanes replace the reader below 1200 with a Back button, phone swipe with snap, "Load more" per lane, realtime updates per lane | e2e: switch by click and `v`, choice survives reload and follows the account, counts per lane, search per lane, keyboard across lanes, phone swipe (touch emulation), 4+ mailboxes scroll. Changelog fragment with screenshot |
| 10 | Polish, a11y and default | RTL pass, Arabic and Dutch strings, high zoom (200%), screen reader labels for marks and lanes, perf re-measure, admin default for new accounts | e2e: 39-accessibility extended (skip link, landmarks, focus order in both views), RTL spec on the glass shell. Then the default decision (section 4.5) |

## 6. Risks

1. **Scope creep through the existing feature surface.** The POC draws a small inbox; Kite's mail views carry bulk actions, AI badges, notes, translation, summaries, modules, migrations notices and more. Each must be placed, or the glass inbox becomes a downgrade. Mitigation: reuse the parts, restyle through tokens, and list every surface in the PR 5/6 checklists.
2. **Performance of blur over an animated sky**, worst on low-end laptops, phones and with 4+ lanes. Mitigation in 2.5; measure in PR 2 and PR 9, and keep a static sky as the fallback.
3. **Dark theme** is the default for most users and is not designed. Shipping light-only would make the preview look broken for them. PR 3 before PR 5.
4. **Two UIs in parallel** double the e2e surface (188 specs today, many on the inbox) and CI time. Mitigation: run the core specs in both designs, not all; keep the classic period short.
5. **Keyboard conflicts** with the Gmail keys users know (`u`, arrows that extend selection). Mitigation: keep existing keys, add only free ones (question 9).
6. **HTML mail on glass:** mail assumes a white page. The sandboxed frame keeps its own opaque background; only the chrome around it is glass.
7. **Contrast on translucent sheets** depends on what is behind them (the warm lower-right sky). The fills are nearly opaque where text sits; the contrast test checks the worst case.
8. **Breakpoint mismatch** (700/900 vs 768/1024) if the POC values are copied. Section 2.6.
9. **Naming.** "Kite" is a working name; a rename later should not touch code or Cloudflare resources (AGENTS.md forbids renaming those). The visible name already comes from branding (`appName`, Admin → branding), which is the POC's `BRAND`.
10. **Bundle and CSS size**: a parallel set of components and styles grows the client; the classic code is removed only at the end.

## 7. Open questions for Michiel (decided)

**Decided 7 December 2026:** Michiel accepted every recommendation below (the answer after each arrow). He also decided that he reviews and merges every Kite pull request to `main` himself, and the branches `feat/inbox-restyle-primitives` and `feat/inbox-zero-look` have been deleted (question 6).

1. Target branch and release flow: there is no development branch, every merge to `main` deploys production. Small PRs to `main` behind a flag, or a long-lived `feature/glass-inbox` branch? → Small PRs to `main` behind the flag; no long-lived branch (the two earlier UI branches went stale within weeks).
2. Feature flag or replace the old inbox outright? → Flag: per-account preference `inboxDesign`, opt-in "preview" from PR 5, default after your sign-off, classic removed two releases later.
3. Dark theme: should I design a "night" variant of the glass (deep indigo sky, dark smoked sheets), or ship the preview light-only first? → Design the night variant (PR 3) and show you screenshots before the preview switch appears; until then only the development route `?inbox=glass` exists, and it forces light in the mail views.
4. Font: Fira Sans (+ Condensed for counts and tags) in the glass design, or keep Geist? → Fira Sans self-hosted for the glass design, "Match style" picks it, any explicit Font choice (including dyslexia-friendly) still wins.
5. Naming in code: keep "Kite" in code, tokens and keys, and take the visible name from the existing branding setting? → Yes; code says `glass`/`kite` as now, the visible name comes from `appName`, Cloudflare names never change.
6. The branches `feat/inbox-restyle-primitives` and `feat/inbox-zero-look`: both were squash-merged (#116, #128) and are ~360 commits behind. Delete them? → Delete both; nothing in them is missing from `main`.
7. Scope: only the mail views (lists, reader, compose) in the glass design, or Settings, Admin and module pages too? → Mail views only in this project; the rail links to the other pages, which keep the current look for now.
8. The empty reader: the POC holds one hint card, Kite's shows the command center (counts, For you, migrations, admin health). Which wins? → Clear glass with the hint card plus the For you and migrations cards as floating glass cards on the clear sheet; counts move to the list header.
9. Keys: POC `U` toggles read and `S` stars; in Kite `u` is "back to list" (Gmail). Keep Gmail's keys and add only new ones (`v`, `s`, Left/Right in lanes, `Shift+U`/`Shift+I` for unread/read)? → Yes, keep the existing keys and add those.
10. The rail must also hold user folders, module links (Calendar, Drive, Money Watch, For you, Kite AI), connected accounts, Settings and Admin, which the POC did not draw. Fine to place them as quieter sections below Mailboxes, designed in PR 4 with screenshots for review? → Yes.
11. Screenshot tests: attach captures to every PR for review, or add pixel-diff tests that fail CI? → Captures attached to PRs, no pixel-diff gate (fonts and blur render differently per machine and would make CI flaky).
12. Lanes: show the mailboxes of the current All mailboxes filter (so a hidden mailbox has no lane), in the sidebar's mailbox order? → Yes, lanes follow `viewMailboxes` in sidebar order.
13. Snooze: keep Kite's time picker (with "Tomorrow 09:00" first) rather than the POC's fixed tomorrow 09:00? → Keep the picker.
14. Ambient sky animation: on by default on desktop, off on phones, with a setting to turn it off? → Yes.
