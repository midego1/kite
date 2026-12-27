# Kite for macOS

A native Mac client for Kite in Rust on [GPUI](https://www.gpui.rs), Zed's UI framework. The plan, the budgets and
the roadmap are in `docs/macos-app/PLAN.md`. This is **phase 2b**: it signs in to a Kite, syncs its mail into a local
cache, shows the rail, the conversation list and the reader, marks what you open as read, searches the cache as you
type (with Kite's server filling in mail the Mac does not hold) and has a command palette. It does not write or move
mail yet.

Apple silicon and macOS 14 or later only. The core crates also build and test on Linux, which is where CI runs them
first.

## Layout

```
apps/macos/
├─ Cargo.toml            the workspace (edition 2024); Cargo.lock is committed
├─ rust-toolchain.toml   the Rust that GPUI's Zed tag builds with
├─ deny.toml             licences, advisories and sources (cargo-deny)
├─ crates/
│  ├─ kite-core/         no UI: OAuth sign-in, the JMAP client, the sync engine and its outbox, the realtime
│  │                       socket, the store (rusqlite with bundled SQLite and FTS5, schema migrations), search
│  │                       and its thread, the reader's HTML and images, the calendar (its store, sync, repeats
│  │                       and layout), Drive (its cache, sync, sorting and downloads), drafts (their store,
│  │                       sync, replies and the editor's document), the demo mailbox, paths, timing log
│  ├─ kite-glass/        the design: colours, tokens.rs (generated from the web's glass.css), theme and the first
│  │                       kit parts in GPUI (sky, sheet, button, tag, key cap, empty state)
│  ├─ kite-mac/          the macOS glue behind the `Platform` trait: WKWebView (the reader's and the composer's
│  │                       editor), the Keychain, the web sign-in sheet (ASWebAuthenticationSession), Quick Look
│  │                       (QLPreviewPanel), the power state (objc2, IOKit), notifications with their actions, the
│  │                       Dock badge and Sparkle (the updater, loaded at run time)
│  └─ kite-bench/        seed, headless benchmark and report
├─ app/                  the binary: window, rail and host, sign-in, mail list, search and reader, the Agenda,
│                          Drive, the composer, the text field, command registry and palette, module registry,
│                          smoke run
├─ resources/            Info.plist, entitlements and the composer's editor script
└─ scripts/              bundle.sh, sign.sh, notarize.sh, dmg.sh, on-main.sh, publish-update.sh, appcast.mjs and
                           release-notes.mjs (updates), bench.sh, gen-tokens.mjs, gen-calendar-fixtures.mjs
```

GPUI is pinned to Zed's `v1.31.0` tag (`d62d34e7670e83f6972ce583a54530bab66e8d9e`). Moving it is a pull request of its
own (`chore(macos): GPUI to Zed vX.Y`) that CI benchmarks against `main`.

## Building on a Mac

You need Xcode 26 with its Metal toolchain (GPUI compiles its shaders at build time, so the app never compiles them
at launch), and rustup; `rust-toolchain.toml` picks the Rust version.

```sh
xcodebuild -downloadComponent MetalToolchain   # once
cd apps/macos
cargo run -p kite-app                          # a debug build of the app
scripts/bundle.sh                              # dist/Kite.app, release, signed ad hoc
open dist/Kite.app
```

A download build is signed with the Developer ID, notarised and put in a disk image by
`.github/workflows/macos-release.yml` on a `macos-v*` tag, which also makes the GitHub release "Kite for macOS
<version>" with the disk image and the version's notes from `CHANGELOG.md`; `docs/macos-release.md` has the secrets it
needs and the steps to make them. A tag's build is also published as the Stable update, and every merge to `main` that
changes the Mac app as a Beta: the app checks for one with Sparkle (Kite > Check for Updates…, and once a day by
itself), on the Stable channel or, with Kite > Get Beta Updates, on Beta. The updater starts only in a build whose
`Info.plist` carries Sparkle's public key, so local and pull request builds never update.

Type the address of your Kite, or your email address on it (the app then looks for Kite at that domain and at
`mail.<domain>`), and sign in in the sheet that opens; the app asks for reading, organizing and sending (`mail:read`,
`mail:organize`, `mail:send`) and keeps only the tokens, in the login Keychain. It keeps one account: signing in as
someone else removes the previous account's tokens and mail from the Mac.
**Look around first** opens an invented demo mailbox instead, which never reaches a server (`KITE_DEMO=1` does the
same). In the list, `j` and `k` move, `↩` opens, `⎋` closes, `g` then `i`, `s`, `t`, `d` or `a` goes to Inbox,
Starred, Sent, Drafts or Archive, `/` searches, and `⌘R` checks for mail. `⌘K` opens the command palette,
`⇧⌘L` switches between light and night, and `⌘Q` quits. Keys without ⌘, ⌥ or ⌃ never act while you type in a
field: there they type. `?` or `⌘/` (Help > Keyboard Shortcuts) lists every key of the command registry by where it
works (`app/src/shortcuts.rs`), and View > Density chooses Compact, Default or Comfortable rows for the list, kept for
this Mac in `view.json` in the app's folder (`kite_core::list_density`).

Nothing is reported off the Mac. What the app writes to standard error goes to its log when it was started from the
Finder or the Dock (`~/Library/Logs/Kite/kite.log`, moved aside to `kite.old.log` past 2 MB at a start and, during a
run, at the next minute's check; `kite_core::log_file`), and Help > Open Log File opens it in Console. Started from a
terminal, the app keeps writing there; `KITE_LOG_FILE=1` sends it to the log anyway.

### Search

Search (`crates/kite-core/src/search.rs`) runs on a thread of its own with a read-only connection to the cache, so
typing never waits for it: each keystroke interrupts the query still running and asks again, and only the newest
answer is drawn (PLAN.md 4.3). An answer is the conversations of the newest 1,000 matching messages by date (a
message's local key follows the date it was received, so the index lists matches in that order), newest first, plus
the rows of the first 60, read on that thread; the list keeps its model and swaps the keys, and each row's text is made
once per conversation and kept while it is listed. Words match as prefixes from two letters on, `"quoted words"` as a
phrase, and these operators narrow it, as on the web: `from:`, `to:`, `subject:`, `has:attachment`, `is:unread`,
`is:starred`, `before:2026-01-31` and `after:` (local days). Every folder is searched but Spam and Trash, unless one
of those is open; a mailbox chosen in the rail narrows it to that mailbox. Once typing pauses for 250 ms the sync
engine asks Kite (`Email/query`, at most 100) for the same search, fetches what the Mac does not hold yet, and the
list adds it: what matches the cache's own rules (Kite matches `from:` and `subject:` inside words, the cache by
word, so the server's `from:anna` for Joanna is left out). `⎋` clears the search, then goes back to the list; `↩` or `↓` moves into the results.

The search field is `KiteTextField` (`app/src/text_field.rs`), the one text field of the app: the macOS input
handler (marked text and IME), word moves and deletes with ⌥, line moves and deletes with ⌘, selection with ⇧,
undo and redo (`⌘Z`, `⇧⌘Z`, typing grouped by the second), copy, cut and paste, and a clear button where a view asks
for one.

### Sign-in and sync

Sign-in is OAuth with PKCE against Kite's app resource (`docs/app-sign-in.md`): the app registers itself as a public
client, the system's web sign-in sheet shows Kite's own page, and `net.midego.kite:/oauth` brings the code back. The
sync engine (`crates/kite-core/src/sync/`) runs on a thread of its own with its own connection to the account's cache
(`<data dir>/<account>/mail.sqlite`); the window only reads it. The first sync asks for the mailboxes, then the newest
100 conversations of every list, Inbox lists first, so the list paints after the second request; older mail, up to
5,000 messages or 90 days per list, and the bodies follow in the background (at most 50 messages or 8 MB a request),
which waits in Low Power Mode and on a battery under 20 %. While Kite's storage is out of
reach a body shows its preview, holds up no other and is asked for again after ten minutes, or when its conversation is
opened; until then it cannot be forwarded, since the forward would carry nothing of it. When the storage answers but
refuses the HTML of one mail, Kite sends its plain text and says so (`kite:bodyUnavailable`): the app reads, answers and
forwards it like any other mail, and asks for the whole one again after ten minutes, an hour, six hours and a day of
running, and whenever its conversation is opened in that time. After that the text stays.

Changes come from Kite's mail change log (B2): one request asks `Email/changes` from the state the cache holds, with
an `Email/get` of what it says was created and of what was updated (back-references, so the messages come in the same
round trip), and the Mailbox list beside them; a page of at most `maxObjectsInGet` changes, the next page asked at
once while `hasMoreChanges`. A state is opaque to the app (signed by the server). `Thread/changes` is not asked:
conversations are built here from their messages. When Kite cannot go on from the state (`cannotCalculateChanges`:
a state from another epoch after a restore, one pruned away, or a mailbox gained or lost), the app reads every list's
newest 200 again without dropping what it holds, and checks the mail it holds beyond them by id, 500 a list at each
following sync (polled also while the socket is open) until every list is checked, since the log never names what
changed in the gap; against a server before B2 it compares per-mailbox
revisions instead, reads the newest 200 of the mailboxes that moved and checks the other messages held of them by id,
at most 500 a list per change, newest first, the next change going on where that one stopped.

While the realtime socket (B3, `kite_core::realtime`) is open, its word replaces mail's poll: `new_message` at
delivery, `agent_draft`, and `revision` with `changed: true` (the hub's check every 15 seconds while an app is
connected) each ask for changes at once, and the minute's poll only gives the calendar and Drive their turn. The socket opening (also after a drop) asks once, for what was not announced while it
was closed; while it is closed, mail is asked every minute again. A failed request waits its backoff (from 5 seconds,
doubling up to 5 minutes) and is then asked again whatever the socket says: its words in the meantime wait for the
backoff too, and only asking (the window coming forward, the Mac waking) cuts it short. A sign-in the socket is refused with stops it (the engine's own request
then says the sign-in ended). The window coming forward and the Mac waking ask for changes too. Marking read is written
locally first and sent from the outbox (`outbox.sqlite`, apart from the cache); a sync keeps the local state until
the server confirms it. A request that does not get through never counts against an action; a refusal of the action
itself backs it off on its own.

### Triage

Archive (`e`, `y`), Delete (`#`, `⌫`), Delete Forever (no key), Move to Spam (`!`), Star or Unstar (`s`), Mark as
Read and Unread (`⇧I`, `⇧U`), Move to Inbox and Move to… (`v`, which lists the Inbox, Archive and the mailbox's own
folders) act on the open conversation, or the chosen row, from their keys, the **Message** menu and the palette;
`g !` and `g x` show Spam and Trash. What each does to which conversation is the core's
(`crates/kite-core/src/sync/triage.rs`: `plan`, `allowed`, `leaves`, `shown`, `move_choices`), and the web's keys
(`message-shortcuts.ts`): Read acts on the whole conversation in its mailbox, Star on its newest message in the
row's folder (as the row's star is that folder's; taking it off takes every star in the conversation), a move on the
row's folder. Delete moves to Trash, from Spam too, and does nothing in Trash: outside Drafts, `#` never deletes
anything for good. Delete Forever, in Trash and Spam only, and Delete on a draft (`#` in Drafts) delete for good, and
ask first in the web's words ("Delete forever?", "Delete this draft?"): a sheet over the view, where Return does it
and Escape does not. Drafts are never moved. Move
to Spam is a plain move of mail that came in (nothing in Sent, Drafts or Spam): reporting spam, which trains the
filter and can block the sender, is the web's, since JMAP has no such call; Move to Inbox takes mail out of Spam.
A sign-in that may only read mail (no `mail:organize`, or a read-only account) offers none of them, and the list's
status says why. The view (`app/src/mail.rs`) takes the row out (or shows its new state) in the same frame, goes on
to the next older conversation when it was open, and sends the action with a token; until the engine says it is in
the store (`SyncEvent::Applied`) the row stays as shown, whatever the list reads meanwhile.

The engine writes it in the cache in one transaction, then queues it in the outbox (only what the cache took, so a
sync never keeps a change the cache does not show): a read mark and a star as `mail.seen` and
`mail.flagged`, a move as `mail.move` (one `mailboxIds` patch per message), a deletion for good as `mail.destroy`,
which waits 10 seconds before it goes. Kite's server deletes only from Trash and Drafts and moves anything else to
Trash (`src/lib/jmap/email-destroy.ts`), so a deletion for good in Spam is a move to Trash, sent at once, and then the
deletion, all queued at once or none. All of them go in one `Email/set`. A change and its opposite cancel out while neither has gone; while a
change waits, a sync keeps what it gave the message, and a message deleted on the server drops its waiting changes
without a word.

What a failure does to a waiting change:

- Not through, or maybe done (no connection, a TLS failure, a timeout, a 5xx, a 401 or 408, a `serverFail` or
  `serverUnavailable`): tried again later, never counted. Each change is marked as maybe done before its request
  leaves, and unmarked only when the request certainly did nothing.
- A 429: no mail change is sent for 30 seconds from the answer (also one changed meanwhile), not counted.
- The whole request refused (any other 4xx, 403 and 404 included, or a method error such as `invalidArguments`):
  each change in it counts, backs off on its own, and is given up after 8 tries.
- One message refused with `forbidden`, `invalidPatch`, `invalidProperties` or `tooLarge`: given up at once. A
  deletion for good from Spam goes with its move to Trash (without it the server would only move the message).
- One message refused otherwise (`overQuota`, `rateLimit`, ...): counts and backs off like a refused request.
- One message `notFound`: its changes go without a word (a deletion of it is done).
- A missing `mail:organize`, or a `forbidden` or `accountReadOnly` for the whole call: everything waiting is given
  up, and the sign-in is read-only from then on.

A change given up is put back: the message is read again from the server (noted in the cache first, so a restart
still does it) and a toast says so. The same note closes the gap between the two writes of an action: the cache's
transaction also notes the messages it changed, and the note is cleared once the outbox holds the change, so an app
stopped between the two reads those messages again from the server at its next start instead of showing a change
that never goes out. An Undo of a deletion for good notes its messages before taking the deletion back. Delete
Forever acts only on the messages the question was about: the view sends their ids with the action, asks again when
the conversation holds others by the answer, and the engine deletes nothing for good without them. Offline, the changes
wait in the outbox, survive a restart, and the list's status says how many wait.

**Undo** (`⌘Z` in mail, and the toast's Undo) takes back the newest of the last 20 actions: the row shows as it was at
once, a change that has not gone is dropped, one that went gets the opposite change for the messages that still have
what it gave them (a message changed since stays, and the toast says so), and a deletion for good comes back whole
within its 10 seconds (from Spam, moved back there, the deletion and its move taken back together), in the mailbox
it was deleted from; one sent with its answer lost may have gone through, so it stays, and the toast says so. An
Undo that cannot be written stays, so it can be tried again. The undo list lives as long
as the window's engine: what was done from the cache before the first engine started is handed to it in order and
stays undoable, but when the engine starts again, nothing done before can be undone, and Undo is taken away.

### New mail

The app tells exactly the mail the web tells: each message the hub announces with `new_message` while the socket is
open, once a sync has brought it here, unread and in neither Spam nor Trash, is told as a macOS notification
(`kite_core::new_mail`, handed to `UNUserNotificationCenter` by `kite_mac::notifications`): one per message with its
sender, subject and preview, up to three at once; more are told as one ("12 new messages", with who they are from).
The server announces no mail the Screener holds or shows as a new sender (its Inbox mode), no spam or trash and nothing
read where it came from, so none of that is told, and neither is mail that arrives otherwise: approved in the
Screener, moved back to the Inbox, imported, the first sync's, or delivered while the socket was closed. What is told
follows the words, not the times the messages carry, so mail committed out of order is still told; an announcement is
waited for 15 minutes and told once. Each notification about one message offers **Archive** and **Mark as Read**,
which act on its conversation as `e` and `⇧I` do, through the outbox (so they wait offline, and a read-only sign-in
changes nothing), without an Undo, since no window says what was done; an answer given as the app starts waits for its
account's engine. A click brings the app forward. Leave to notify is asked the first
time there is new mail; refused, nothing is shown or asked again. While the app is in front, mail goes to
Notification Center without a banner (the window lists it); the Agenda's reminders still show. The Dock icon's badge
counts what the web counts: the unread Inbox messages on the server (`kite:unreadEmails`, which leaves snoozed mail out
until it comes back; JMAP's `unreadEmails` from a server before it), over every mailbox. The server counts every
message for it, so it is read only after a sync of mail that brought a change, and otherwise every 15 minutes (a snooze
that runs out is in no change); a read that fails keeps the number it had and is tried again at the next poll, without
holding mail up. What is done here moves it at once, and changes the outbox has not sent yet are counted as done, except
for snoozed messages, which the server's count leaves out whatever is done to them. It goes when there are none or on
sign-out.
Notifications need the app's bundle: a binary run outside `Kite.app` shows none.

The reader shows HTML mail in one WKWebView with a strict content security policy, no network and no navigation (links
open in the browser), and plain text natively. Images attached to the message show at once; remote images stay
blocked until **Load images**, which fetches them through Kite's image proxy.

### Writing

New Message (`c`, `⌘N`), Reply (`r`), Reply All (`a`, `⇧R`) and Forward (`f`) open a composer in a window of its own:
GPUI fields for To, Cc, Bcc and the subject, and the body in a WKWebView (`kite_mac::editor`) running the small
contentEditable editor in `resources/composer/editor.js`, so typing gets the Mac's input methods, spelling,
autocorrection and dictation. Its document (`kite_core::compose::editor`) runs only its own scripts, by a nonce made
fresh for each document (128 random bits), loads nothing from the network (the reader's rule list and a
Content-Security-Policy with `default-src 'none'`) and hands the draft to the script as an escaped string, so a quoted
message can neither run a script nor end the editor early. The draft's HTML is never put
in as HTML: the script parses it in an inert document and rebuilds only what the web composer's outgoing allowlist
keeps (tags, attributes, styles, link and image schemes), and pasted or dropped content goes in as plain text, as on
the web. Its one bridge, the `kite` message handler, hears only the main frame and carries the editor's text and
timings, which the app reads as data. The toolbar has bold, italic, underline, lists, quote and link (the script
refuses other commands and unsafe link addresses); the text/plain alternative is made in the page by the web
composer's rules (`htmlToPlainText`). `scripts/composer-editor.test.mjs` checks all of it in jsdom.

- **Nothing typed is lost.** The editor hands the body over 200 ms after the last key (and at once before the window
  closes), and every change is written to the draft's row in `drafts.sqlite` (`kite_core::compose::store`, beside
  the outbox, `synchronous = FULL`) on a writer task off the UI thread. A composer still open when the app quit or
  crashed opens again at the next start.
- **Saved to Kite's Drafts** by the compose task of the sync engine (`kite_core::compose::sync`) 3 seconds after the
  last change and at once when the window closes, through one outbox action per draft (`compose.save`), which keeps
  the work across a restart and wakes the engine. JMAP mail cannot be changed, so each save creates the new version
  first and destroys the earlier copies in a second request once it exists, so a refused save never loses the version
  before; a destroy that does not get through is kept with the action and made first by the next run. The copies are
  found by the draft's own Message-ID (Kite keeps it for apps, `urn:kite:app` → `compose.draftMessageId`), so a save
  whose answer was lost leaves no second copy once the next one is through. Against a Kite before that, the copy
  saved last is destroyed by its id. A refused save keeps the text here, says why in the composer and is tried again
  with the outbox's backoff.
- **Replies and forwards** follow the web's rules (`kite_core::compose::reply`, a port of
  `src/components/message-actions/utils.ts`): `Re:`/`Fwd:` once, the sender (or the recipients of your own message),
  everyone else on reply all without your own addresses, the quote and the forwarded header block in the web's
  `kite-quote` wrapper. The headers the cache does not keep (Message-ID, References, Cc) are read from Kite before the
  first save; a reply all's Cc is filled in then, unless you changed it, and the threading headers go with the draft.
- **Delete Draft** removes it here at once and from Kite's Drafts when the engine gets to it.

- **From** is one of the addresses Kite lets you send as from the draft's mailbox, read with `Identity/get` (the
  mailbox's own addresses and connected accounts) into `drafts.sqlite` when the engine starts and every half hour (a
  minute later when a reading fails, which never holds up saving and sending); with more than one, the composer offers
  them as a choice. A draft from any other address is not sent.
- **Send** (`⌘↩`) checks the draft as the web does (at least one recipient, every entry an address, nothing typed
  after an address's closing bracket), again as it is queued, then holds it for your undo-send delay (Kite's
  `urn:kite:app` → `compose.undoSendSeconds`, read from the session again with the From addresses, so a change on the
  web counts; 5 seconds when Kite does not say): the window shows "Sending…" with **Undo** and closes when the delay
  is over. The compose task then saves it and hands that copy to `EmailSubmission/set` (`kite_core::compose::send`). A
  send goes out at most once: the draft is marked as out before the request leaves (Undo can no longer win, and only
  that send and version is), a request that never reached Kite (no connection) waits for the next try, and one whose
  answer was lost, or that Kite answered with a server error, is never asked for again but checked by the id of the
  copy sent. Kite keeps no record of a send and only takes the draft out of Drafts, which another client can do too,
  so the draft opens again either way, saying it was most likely sent (gone from Drafts) or may not have been (still
  there), to look in Sent first; a copy still there is looked for again a few times first, since Kite takes a draft
  out of Drafts only once its send returned. A refusal opens the draft again with why, also after a restart. A connected
  account's send whose final answer was lost (Kite's "Delivery unknown") is said as uncertain, never as "Not sent",
  and that warning stays with the draft through later saves until it is sent again. The undo delay counts from the
  moment Send was pressed, the send uses the body as the editor handed it over (it waits for the editor's answer, and
  says so instead of sending when that does not come), and a window closed before the send was queued stays open
  should it not be.
- **Signing out** deletes the drafts on this Mac, so with a send still held (waiting for its undo delay or a
  connection, or out with no answer yet) it asks first: **Send Now** sends the waiting ones at once and signs out once
  every send has gone or been checked, **Discard and Sign Out** takes the waiting ones back (one already out is still
  checked first, and one that comes back to wait because it never reached Kite is taken back too), and a send that
  comes back meanwhile stops the sign-out with its window open; drafts Discard took back then come back to their
  windows. While it asks and waits no composer can queue a send (Send says why), so nothing is deleted unasked; when
  the sign-in ends meanwhile, the question goes and the drafts stay for the account's return. The drafts Discard took
  back are deleted with the folder even when Kite never had them (`signin::Drafts::Keep` names them), while another
  draft not saved yet still keeps it.
- **Nothing else deletes held sends or unsaved drafts.** An account's folder (or the demo's) is only deleted through
  `kite_core::signin::remove_folder`, which keeps the folder when its drafts still hold a send that has not settled or
  a draft whose latest version (its attachments included) Kite does not have yet. The waiting sends become drafts
  again, so they never leave by themselves; one already out is checked, and an unsaved draft saved, when that account
  signs in again. This covers signing in as someone else after a sign-in ended (the account replaced loses its
  sign-in, but its folder stays and the new mailbox says so, as it says a removal that failed), signing out of the
  demo and making the demo again (around its drafts), and Sign Out itself should a send appear after it asked. Only
  **Sign Out Anyway**, offered when the drafts cannot be read, deletes the folder regardless. A test fails on any new
  code that deletes files, or SQL that deletes the drafts' rows, without being reviewed for this
  (`every_deletion_of_files_is_reviewed_for_unsent_mail`; it reads each file without its `#[cfg(test)]` items,
  wherever they are).
- **After a quit**, the sends this Mac still held go (or are checked) at the next start without a window of their own,
  and the mailbox says so once (PLAN.md 2.4). The compose task says which it holds on its first step, before it can
  send any, and the app leaves out those its own composers sent since it started.
- **Bounced addresses** (Settings → Bounced addresses on the web, `GET /api/suppressions`) are named under the fields
  in the web's words, and Send asks once before sending to them; Kite refusing a send for a newly listed address opens
  the draft again with the address named.

- **Attachments** (Attach…, `⇧⌘A`, or files dropped on the window outside the text; `kite_core::compose::attachments`)
  are kept with the draft in `drafts.sqlite`, bytes and all, so they survive a quit or a crash like the text. Kite's
  limits are checked before a file is read (each read stops a byte past one file's limit, so a file that grew meanwhile
  is never read whole), and again by the drafts' store against the files the draft holds, in the write that adds
  them (so two attaches started together cannot pass them between them), in the web composer's words: the count and the bytes a send accepts
  (`urn:kite:app` → `compose.maxAttachments`, `maxAttachmentBytes`; 10 and 25 MB before Kite says) and one upload's
  size (`maxSizeUpload`, 10 MiB). A kind of file the web warns about before opening (a program, macros, a disk image, a
  web page, an archive; the rules of `drive::risk`, ported from `src/lib/email/attachment-risk.ts`) carries that
  warning on its chip. The compose task uploads each file once (`/jmap/upload`, through the transport's uploads as
  Drive's parts go, so a large file on a slow link is not cut off by an ordinary request's minute) and every save
  names the blob it got;
  a save also asks which files the new copy holds, and when Kite no longer has an upload the save does not count, the
  composer says so and the next save uploads the file again. An upload whose answer was lost is made again (Kite keeps
  the first one unused). A forward carries the original's files on, as the web does: they are read from Kite with
  the forwarded message's headers (each download stops at the size one file may be, whatever Kite listed), kept with
  the draft once, and any that would not fit (beside files the person added meanwhile too) or that Kite no longer has
  are named in the composer. While a file is being read, Send waits (it says so) and a close waits for it. JMAP's `maxSizeAttachmentsPerEmail` (20 MiB)
  is not used: Kite does not enforce it, and its send limit is the administrator's (`maxAttachmentBytes`).

### Modules

Calendar and Drive (PLAN.md 7.7) join through `app/src/modules.rs` without changes to the shell: a module declares its
id, title, the JMAP capability the server must offer, the view the host shows in place of the list and reader (built
from a `ModuleHost`: the account, its cache, its credentials, the engine's commands and change events), the rail's
count, and its sync task, which runs on the account's engine with the same JMAP client, token and outbox
(`DomainSync`). Its outbox actions name an entity and carry a client id: one entity's go in order, entities do not hold
each other up, and a replay never makes a thing twice. Its errors back it off without stopping mail; a 403 for its own
scope hides it, a 404 reads the JMAP session again, and a sign-out pauses it with its outbox kept. Its commands carry
its key `context`, so its keys apply only in its view. `crates/kite-core/src/example.rs` and `app/src/example_view.rs`
("Voorbeeld", debug builds with `KITE_EXAMPLE_MODULE=1` only, since it reaches the server's example routes and adds
its table to the account's cache) run that whole chain, and `the_example_module_runs_through_the_chain` does it
headless. The shell tells a module's view when it is shown and hidden (`ModuleEvent::Shown`, `Hidden`): shown, it
takes the focus and tells its sync it is on screen.

### Calendar

The Agenda (PLAN.md 7, steps A1 reading and A2 writing) is the first module. The rail lists it while the account's
JMAP session names it in `urn:kite:app` (the sign-in granted `calendar:read` and the module is on for the person);
`⌘2`, `g c` or the rail open it, `⌘1` goes back to mail. When the session stops naming it (the module turned off, or
`calendar:read` refused), it leaves the rail, its cache and any waiting changes are wiped (the person is told when
changes went), and the session is read again every 15 minutes, at a poll, to see it come back. A sign-in without
`calendar:write` only reads: a change it made is given up and the window read again.

- **Store** (`kite_core::calendar::store`, migration 5): `calendar_event` holds the server's rows as they are, with a
  hash of each whole row, and `calendar_fts` their titles, places and descriptions. A series is one row.
- **Sync** (`kite_core::calendar::sync`, its own `DomainSync` task): the change log's state first, then every event
  from a year back to two years ahead, read half a year at a time, one request per step so mail's own work goes on
  between them (six parts in all); after that the change log (`GET /api/calendar/changes?since=`, a page at a time).
  When the log cannot answer (410, or 409 before the server's update) the window is read in full again and compared
  by row hash. A check runs at once when the Agenda opens and when the realtime socket says the calendar changed
  (`kite_core::realtime`: `module_changed`), every minute while it is on screen, else every 15. A month outside the
  window is fetched when it is shown.
- **Writing** (`kite_core::calendar::write`): a click in an empty slot asks for a title there; a drag on the grid makes
  an event of that length, moves one or changes its end; `c` or `⌘N` opens the editor for a new event, `↩`, `⌘E` or
  a double click for the chosen one, and `⌫` deletes it. A series asks first: only this time, this and the following,
  or all. The change is drawn in the same frame, stored in one transaction and queued in the outbox
  (`calendar.create`, `calendar.update`, `calendar.occurrence`, `calendar.delete`), which the sync task sends before
  it reads. Every new event carries its id and the event or series a change makes its `newId` (both chosen once, by
  the view), so a retry is answered with what the first made. A new event always has a mailbox (the one inviting,
  else the first): an edit cannot set one, and an existing event offers only its own to send invitations from, or
  says it has none. Invitations go out only with `mail:send` and a sender chosen; a guest list without them is given
  by a second request that sends nothing. A refusal is counted and given up after eight tries, a server error too
  (reading goes on meanwhile, and a change that invites stops inviting after one, saying they may not have gone out,
  with Resend), and the window is then read again so the server's copy comes back. A change sent whose answer was lost
  (no answer in time, or the connection lost after it went out) is sent again as it was when the server knows it by
  its id, and otherwise without its invitations, so they never go out twice; one that never left the Mac (no
  connection was made) simply waits.
- **Undo** (`⌘Z`, and the toast's Undo): a change the server cannot have received yet is dropped and its rows put
  back; one it may have received, even without an answer, stays and its opposite goes after it (an event made is
  deleted, an edit changed back, a deleted event made again with its id and without inviting its guests again).
  Undoing an edit is refused once the event was changed since, elsewhere or by a later change here.
  Undo finds its change by the action's client id, since an outbox key is used again once its row is gone.
- **Reminders** (`app/src/calendar_reminders.rs`, `kite_core::calendar::reminders`): every 30 seconds the app hands
  the reminders that fell due to macOS as local notifications, once; on by default, 10 minutes before, changed per
  account from the Calendar menu.
- **Repeats** (`kite_core::calendar::expand`): a port of the web's `expandToolEvents`, in each event's own zone
  (decision 20, `chrono-tz`), worked out for the range on screen and never stored. `scripts/gen-calendar-fixtures.mjs`
  has the web's own code write `crates/kite-core/tests/fixtures/calendar-occurrences.json` (series around clock
  changes, the 29th to the 31st, excluded dates, end dates); the Rust test and `tests/mac-app-checks.test.mjs` hold
  both to it. After changing the web's repeat rules, run from the repository root:
  `node apps/macos/scripts/gen-calendar-fixtures.mjs` (`--check` only compares).
- **Layout** (`kite_core::calendar::layout`, `screen`, `text`): periods, overlapping blocks side by side, the strip of
  events that take whole days, month cells and the next 90 days, as pure functions with tests. The view
  (`app/src/calendar_view.rs`) reads a span around the period off the UI thread, so moving a few periods on is laid
  out at once; it draws week (the default), day and month in the glass kit, and on the right the chosen event,
  what a search found, or Upcoming.
- **Keys** (context `Calendar`, also in the palette and the Calendar menu): `t` today, `j`/`→` and `k`/`←` the next
  and previous period, `d`, `w`, `m` the views, `↓`/`↑` the next and previous event, `↩` its details, `⎋` closes
  them, `/` searches events, `⇧⌘D` Go to Date…, `⌘R` checks for changes, `c`/`⌘N` New Event, `⌘E` Edit Event, `⌫`
  Delete Event, `⌘Z` Undo Calendar Change, the reminder time and switch, and Open in Browser.

### Drive

Drive (PLAN.md 7, steps D1 reading and D2 writing) is a browser with a cache, not a mirror (decision 17: no File
Provider). The rail lists it while the account's JMAP session names it in `urn:kite:app` (the sign-in granted
`drive:read` and the module is on for the person); `⌘3`, `g f` or the rail open it.

- **Store** (`kite_core::drive::store`, migration 6): `drive_item` holds the rows of the lists, `drive_listing` each
  place (My Drive, Recent, Shared with me, Trash, a folder, the server's half of a search) with its ETag, when it was
  fetched and whether it is whole, `drive_entry` which items a place lists in the server's order, and `drive_file` the
  downloaded files. Folders are kept the same way as files: the 100 checked last, the rest fetched again when opened.
- **Sync** (`kite_core::drive::sync`, its own `DomainSync` task): it checks only the place on screen, with
  `If-None-Match` and the ETag of its first page (B10), so a 304 costs the server no listing and stands for the whole
  place. A changed place is fetched again 500 rows a page, one page a step; the first time it is written page by page,
  later only once whole. Checks run when a place is opened, when the realtime socket says Drive changed
  (`module_changed`), on ⌘R, and every minute while Drive is on screen without the socket. A folder that answers 404
  is forgotten. A search is answered from the cache at once and, once typing pauses, by the server (`q=`, the
  person's own files, as on the web).
- **Gone from the sign-in**: when the session stops naming Drive (`drive:read` taken back, the module turned off) or
  the server refuses `drive:read`, the engine hides the module and the task forgets it: its downloads are stopped,
  `~/Library/Caches/Kite/<account>/drive/` is deleted and Drive's tables are emptied (a download that ends after that
  is deleted too). It comes back, fetched afresh, once a later session offers it again.
- **Sorting** (`kite_core::drive::sort`): the server sorts by date alone, so the app sorts by Name (as Finder does,
  numbers by value), Owner, Modified and Size, folders first. The ranks of a list are worked out when it is read, off
  the UI thread, so a click on a column sorts 10,000 items in about a millisecond.
- **Files** (`kite_core::drive::download`): opened files are downloaded to `~/Library/Caches/Kite/<account>/drive/`
  with Range, so a download resumes; a redirect to the store is followed without the token. The server's ETag says
  whether a copy is current, and the most recently opened files are kept within 2 GB. Space shows a file with Quick
  Look (`kite-mac`, `QLPreviewPanel`), `⌘O` or `⌘↓` opens it in its own app (a copy: changes are not sent back),
  and Download To… and Show in Finder work on the downloaded copy. Downloads (and copies saved with Download To…)
  carry `com.apple.quarantine`, as a browser's do, since the app is not sandboxed; a file that can run code or hide
  other files (`kite_core::drive::risk`: the web's `needsRiskReview` rules plus `.terminal`, `.fileloc`, `.workflow`
  and other Mac types; judged by its name and by the name it gets on disk) is never opened or shown with Quick Look
  by the app (the panel offers to open it in its own app): it is shown in Finder with a note saying why, and
  Gatekeeper checks it when the person opens it there. File names lose bidi and other invisible characters.
- **Keys** (context `Drive`, also in the palette and the Drive menu, as in Finder): `↓`/`↑` (or `j`/`k`) choose,
  `⌘↓`, `⌘O` or a double click open, `⌘↑` the enclosing folder, Space or `⌘Y` Quick Look, `/` or `⌘F` search, `⎋`
  closes Quick Look or the search, `⌃⌥⌘1` to `4` sort by a column (again reverses it), `⇧⌘I` My Drive, `⇧⌘F` Recent,
  `⇧⌘S` Shared with Me, `⌥⌘S` Download To…, `⌥⌘R` Show in Finder, `⌘R` checks for changes, and Open in Browser.
  Writing adds `⇧⌘N` New Folder, `⇧⌘U` Upload Files…, `↩` Rename, `⇧⌘M` Move To…, `⌘⌫` Move to Trash, `⌥⌘⌫`
  Delete Immediately… (in the Trash), `⌥⌘C` Copy Link, `⌘Z` Undo and `⌥⌘L` the list of uploads; Share… and Restore
  from Trash are in the palette and the menu. While a name is typed or a sheet is open, Drive's keys wait.
- **Writing** (`app/src/drive_write.rs`, D2): needs `drive:write` (`DriveApi::may_write`; a sign-in with only
  `drive:read` shows Drive as before, with the write actions off and a note saying why) and a connection (writes do
  not queue offline: Drive has no ids a retry could reuse, so a repeated "new folder" would make two). A change shows
  in the frame it was asked in: `kite_core::drive::edit` lays the changes under way over the list read from the
  cache (keeping the list's sort ranks, so a folder of 10,000 items is laid out again in about 2 ms) and the request
  goes on a thread of its own. A refusal takes the change off with the server's words in a toast (403 this sign-in
  only reads, 404 gone, 409, 413 over the quota); an answer that never came takes it off too and Drive checks the
  place again. A confirmed change stays on screen until the cache shows it, or 15 s at most, after which the server's
  word wins, so a change made on another device meanwhile is what shows. Undo (`⌘Z` or the toast's button, the last
  20 changes) is the opposite change, sent only while the item is still as the change left it (`GET` first): an item
  changed elsewhere meanwhile is left alone and the toast says so. Rows drag onto a folder or a crumb to move; what
  each item allows follows the web (`Allowed`): editors rename, move within the owner's folders, trash and share view
  only; restore, delete forever, edit shares and public links are the owner's.
- **Sharing** (`app/src/drive_share.rs`): the web's dialog: people by address with view or edit (an editor gives view
  only; a typed name stands for an address only when exactly one account has it, and each share shows its address),
  their roles changed or taken back, and public links with an expiry (at most what the server allows, none when it
  turned links off) and an optional password, made only by Create Link; Copy Link copies the active link, and with
  none it asks for Create Link and copies the new one.
- **Uploads** (`kite_core::drive::upload`, `app/src/drive_uploads.rs`): files and folders dropped from Finder (onto
  the list, a folder row or a crumb) or chosen with Upload Files… become rows of `drive_transfer` (migration 7) in
  the account's cache, uploaded by an engine on its own thread, two parts at a time, each streamed from the file as
  it is sent (the memory stays the same whatever the size). Names get the same safe-name rules as downloads. A
  restart picks up every unfinished upload by its fingerprint (`mtime:size`); a part sent twice is the same part; a
  lost answer to "complete" is checked against the item before anything is sent again, and a folder or empty file
  whose answer was lost is looked for by name, so a retry never makes a second file. Offline, uploads wait and go on
  once Kite answers; refusals that will not change fail the upload with the server's words. The toolbar's ring shows
  what is left; its list pauses, resumes, cancels (which frees the space the server reserved) and tries again.
- **Save to Drive** (S1; `kite_core::drive::save`, `app/src/mail_attachments.rs`, `app/src/drive_save.rs`): the
  reader lists the open conversation's attachments under its subject (not the images shown inside a message, and
  only files Kite keeps as attachments, blob id `att~<id>`), each with Save to Drive…, plus Save All to Drive… and
  the command Save Attachments to Drive… (`⌃⌘S`, Mailbox menu, palette). A sheet over the window walks the folders
  of the person's own from the top of My Drive (Drive's Move to… picker), never a linked folder (those stay in the
  browser; the server refuses an app that names one, 403). A file the web's rules flag (`kite_core::drive::risk`)
  is saved only once "I understand the risk" is ticked, which the request says (`acknowledge`). The picker works
  from the keyboard: ↑ ↓ pick a folder, → or ⌘↓ opens it, ← or ⌘↑ goes back, Space ticks the box, Return saves,
  Escape cancels. Each attachment is then a row of Drive's uploads (kind `attachment`): the server copies it
  (`POST /api/drive/attachments/<id>/save`) and nothing is downloaded first. The sheet shows those rows as Drive's
  list of uploads does, and closing it leaves them going. The row names the file it asks for (the route's `id`,
  `drv_` and 32 hex digits, kept in `item_id`), so after a lost answer or a timeout the same request is sent again:
  the server answers the file it made, or 409 `SAVE_IN_PROGRESS` while it is still copying (the save waits and asks
  again), and never makes a second copy. Offline, saves wait; a full Drive (413), a folder or attachment that is
  gone (404) or a refused folder (403) fail with the server's words and Try Again, which asks the server again. A
  file the server flags that the app did not (it also reads inside archives) fails with Save Anyway…, which shows
  the server's own reasons (kept in `drive_transfer.risk`, migration 8) with the same box to tick before it is sent
  again. Without `drive:write` (or with Drive off) none of it is shown. As on the web, a save is not undone with
  `⌘Z`: the copy is an ordinary file, moved to the Trash in Drive.

### Commands

Every command lives in one registry (`app/src/commands.rs`): an id (`view.toggle_appearance`), a name, an optional key,
the key context it applies in (`Mail`, or everywhere), a menu and a check for when it is available. Key bindings, the
menu bar, the handlers and the command palette are all made from it. A new command is one entry there. A key
without ⌘, ⌥ or ⌃ is bound with `&& !TextField`, so it never acts inside a field.

The command palette (`⌘K`, `app/src/palette.rs`) lists the commands that are available where the focus was, the
open view's own first, each with its key; typing filters them (words in order, initials too), `↑` and `↓` choose,
`↩` runs one and `⎋` or a click outside closes it, giving the focus back where it was. The same sheet asks for one of
a few choices (Move to… lists the folders), filtered alike.

### Design tokens

`crates/kite-glass/src/tokens.rs` is generated from `src/app/glass.css` and the label colours of the web app, so the two
never drift apart. After a change to either, run from the repository root:

```sh
node apps/macos/scripts/gen-tokens.mjs           # rewrite tokens.rs
node apps/macos/scripts/gen-tokens.mjs --check   # fails when tokens.rs is out of date
```

The web's unit tests make the same comparison (`tests/mac-app-checks.test.mjs`), so a web pull request that changes a
token fails until `tokens.rs` is regenerated in it.

## Measuring

The launch is measured from the moment the kernel creates the process to the first frame on screen
(`launch_first_frame`); its budget is 150 ms at p95 for a warm launch on a Mac. To check it from a plain checkout (no
secrets, nothing from CI; the first build takes a while because it compiles GPUI):

```sh
xcodebuild -downloadComponent MetalToolchain   # once, if `xcrun -sdk macosx metal -v` fails
cd apps/macos
scripts/bench.sh --enforce                     # builds dist/Kite.app, 20 launches, exits 1 over budget
```

The window opens and closes by itself 21 times; leave the keyboard and mouse alone meanwhile. The table shows p50 and
p95 of `launch_first_frame` against its budget, and the steps before it, in milliseconds since the process started:
`launch_main` (`main` runs), `launch_app` (GPUI is ready) and `launch_window` (the window exists). Other options:

```sh
scripts/bench.sh --runs 40 --enforce            # more launches
scripts/bench.sh --no-build --log launch.csv    # the dist/Kite.app that is there; keep the log
scripts/bench.sh --compare other/Kite.app       # interleaved launches of another build, with a comparison table
scripts/bench.sh --compare other/Kite.app --base-seed other/kite-seed
                                                # the same, its account seeded by its own kite-seed (needed when
                                                # this build migrated the cache: an older build cannot open it)
scripts/bench.sh --search --enforce             # search instead: types queries on 100,000 messages (30 ms at p95),
                                                # then opens the Agenda on 5,000 events and moves its periods,
                                                # then Drive with a folder of 10,000 items
```

`--search` seeds an account of 100,000 messages and has the app type the benchmark's queries into its search field,
one keystroke every 150 ms (`KITE_BENCH_SEARCH=1`), three times: `search_keystroke` is the time from a key to the
frame that lists its results. Its detail adds `query_ms` (the search thread), `query_cpu_ms` (the CPU time within
it: the rest is the thread waiting, descheduled or on page faults) and `ready_ms` (the key to the
results listed on the UI thread). When the run ends it prints p50, p95 and the worst of both, then the verdict that
PLAN.md 5.4 (decision 1) asks for: `search_keystroke` against its 30 ms budget, and `palette_open` and
`palette_filter` (the run also opens the palette ten times and types into it) against one frame, 8.3 ms. On a Mac
that one command is the whole check; with `--enforce` it exits 1 over budget. The run then opens the Agenda five
times on the seeded calendar, presses its period keys (`calendar_open`, 100 ms; `calendar_period`, 16 ms: two
frames at 120 Hz; PLAN.md 7.6) and makes an event with `c`, a title and ↩ (`calendar_editor_open`, the editor's first
frame, 50 ms; `calendar_write`, from ↩ or a drag's release to the frame that shows the change, 8.3 ms). Then it
stars, archives and takes back an Inbox conversation ten times (`mail_action`, from a triage key or `⌘Z` to the frame
with the row changed or gone, 8.3 ms; PLAN.md 4.1), and opens Drive five times: My Drive (`drive_open`, 100 ms), the
seeded folder of 10,000 items with `⌘↓` (`drive_folder`, 50 ms), sorted by each column (`drive_sort_frame`, 16 ms),
back with `⌘↑`, and the seeded downloaded file with Quick Look (`drive_quick_look`, 100 ms). Last it opens a composer
five times (`composer_open`, New Message to the window with its editor ready to type in, 100 ms; PLAN.md 4.1) and
types "Kite types well" into each, one key every 150 ms, as key events sent to the window, so they take the
keyboard's path into the WKWebView (`composer_keystroke`, 16 ms: measured in the page from the key event's own time to
the next frame WebKit draws, `to=frame`, with the key to the change in the page as `handled_ms`). On CI's VM the window
is not visible, so it has no display link and draws only when input arrives: its `search_keystroke` there is about the
150 ms between keys, `ready_ms` and `query_ms` are the parts that say something, the palette has no budget there, and
the editor draws no frame, so `composer_keystroke` records the key to the change in the page (`to=change`) and has no
budget either. The two ends are rows of their own in the results, and only `to=frame` is held to the budget, on any
machine.

What only a real Mac can tell about the composer, and decision 1 (PLAN.md 5.4) weighs: the time from a key to the
letter on the display (`to=frame` measures up to WebKit's next frame, not the compositor's), typing with an input
method (marked text, Japanese and Chinese), autocorrection and spelling as you type, dictation, and how the editor
feels next to GPUI's own fields, at 60 and 120 Hz.

The UI-free half runs on any OS:

```sh
cargo run --release -p kite-bench --bin kite-seed -- --count 100000   # seed the benchmark database
cargo run --release -p kite-bench --bin kite-bench-core -- --enforce  # open, read, search, the Agenda, Drive; exit 1 over budget
cargo run --release -p kite-bench --bin kite-report                   # the table of everything recorded
```

Environment variables of the app: `KITE_DATA_DIR` (where it keeps its data; the default is
`~/Library/Application Support/Kite`), `KITE_BENCH_DIR`, `KITE_TIMINGS=1` (append measurements to `timings.csv`),
`KITE_QUIET=1`, `KITE_LAUNCH_KIND`, `KITE_AUTOQUIT=1` (quit after the first frame), `KITE_DEMO=1` (the demo mailbox),
`KITE_BENCH_SEARCH=1` (the search benchmark), `KITE_EXAMPLE_MODULE=1` (the example module, debug builds) and
`KITE_SMOKE=1` (the smoke run on the demo mailbox: a registry key, the list from the cache, opening a conversation
into the web view, the read state written by the engine, the mail view's own keys, typing a search, the command
palette, triage keys with ⌘Z and Move to…, a composer that takes typed keys, keeps an attached file, holds a send
and gives it back on Undo, and keeps its draft; exits with the result).

With an account, the app also records `launch_first_rows` (process start to the first list rows drawn from the cache),
`thread_open_data`, `view_switch`, `search_keystroke`, `palette_open` and `palette_filter` (one frame at 120 Hz,
8.3 ms); the headless benchmark adds `search_query` (the search thread's work for one keystroke: the fast query, and
the app's own with its operators as `headless-app`, both 30 ms at p95; its first round, on a store just opened with
cold caches, is recorded apart as `headless-app-first`) and `delta_apply` (200 changed messages written by the sync
engine, budget 50 ms at p95; the WAL checkpoint the engine runs once the change is announced is in its detail as
`checkpoint_ms`, not in the time). `kite-seed` also writes a calendar of 5,000 events, 500 of them series
(`kite_bench::calendar`), and the headless benchmark adds `calendar_expand` (a month grid and a week expanded and
laid out from the events held around them, 2 ms at p95; reading them from the cache, off the UI thread, is the
information row `calendar_read`) and `calendar_delta_apply` (200 changed events written as the sync task writes a
page of the change log and the view reading and laying out its period again, 20 ms at p95) and
`calendar_remote_change` (a change made on another device: from the realtime word to the change laid out, through the
Agenda's own sync task over an in-process server, 2 s), and `mail_action_apply` (a triage action made in the cache
as the engine makes it: an Inbox conversation archived, the outbox row and the store's one transaction, then moved
back, 16 ms at p95; the view does not wait for it). The two writes, `delta_apply` and `calendar_delta_apply`,
run in rounds spread over the run (20 and 40 samples a round), and their budgets look at the median of the rounds'
p95s: a CI runner's disk stalls now and then for a stretch, long enough to cover several samples taken back to back,
which used to fail the gate one run in five without anything being slower. A stall now decides one round at most,
while a real slowdown moves every round. `calendar_delta_apply` also records how long each sample waited (`wait_ms`:
the time its thread did not run, on the disk or for a CPU; all of its work is on that thread), and its budget holds
the work, the time less that wait, to 20 ms, and the whole time to 40 ms: GitHub's Linux runners stalled a few of its
commits for 30 to 250 ms in about one run in four (round p95s of 20 to 32 ms, while the median sample took 9 ms, the
same 200 events), and a change that makes many of its writes wait still fails. Its
work is held to the same 20 ms as before, and no other budget changed. When a round is over its budget, the run prints
its slowest samples with their detail (`write_ms` and `wait_ms` tell a stalled disk from a slow layout).
`calendar_remote_change` runs in one process and cannot miss its budget: it
measures the app's part only, and the real path's network, server and realtime hub are not measured. Nor can
`mail_new_message` (new mail reaching the screen, 2 s, PLAN.md 4.1): the hub's `new_message` word handed to the sync
engine, which reads the change log with the message from an in-process server, writes it to a copy of the seeded cache
(deleted afterwards) and tells it as new mail, and the Inbox read again as the list reads it.
It also writes a Drive of a few hundred items and a folder of 10,000
(`kite_bench::drive`; with `--account`, a downloaded file in the account's Drive cache too), and the headless
benchmark adds `drive_sort` (the folder sorted by each column both ways, 5 ms at p95; reading it with its ranks is
the information row `drive_read`), `drive_overlay` (one to three changes under way laid over that folder and sorted
again, as the view does on every change, 4 ms at p95, within the 8.3 ms frame of `drive_action`, which the app
records from a change to the frame that shows it) and `drive_upload_memory_mb` (a sparse 2 GB file uploaded by the
upload engine to an in-process Drive that reads each part as it arrives; the most heap in use meanwhile, counted by
the benchmark's allocator, at most 64 MB).

## CI

`.github/workflows/macos.yml` runs on every pull request and push to `main`; its one required check is **macOS gate**.
A changes job decides whether the change touches `apps/macos/**` or the workflow itself (`scripts/changed-areas.mjs`);
only then do the two heavy jobs run, and otherwise the gate passes without them:

0. **Scripts and tokens, always:** the Mac app's files under the web's Prettier and ESLint rules and its task marker
   policy (`scripts/quality/mac-app-check.mjs`), and `tokens.rs` against `glass.css`. The web checks leave
   `apps/macos` out (the ESLint ignores, tsconfig's `exclude`, `scripts/quality/check.mjs`), because a Mac-only pull
   request skips them; a TypeScript or JavaScript file added here is checked by this job, not by the web's.
1. **Core, on Linux:** `cargo fmt`, `clippy -D warnings`, the tests of the core crates, `cargo-deny`, and the headless
   benchmark on 100,000 messages with hard budgets.
2. **Build and smoke, on a GitHub macOS VM:** a release build with precompiled shaders, every test (the Keychain
   ones included), `Kite.app` bundled and signed ad hoc, the disk image as a dry run of the release's
   (`scripts/dmg.sh`, unsigned), the smoke run, this build's launch against `main`'s on
   the same VM (fails on a regression of more than 25 %), the search benchmark on 100,000 messages (information
   there: `kind=vm` has no budget), and the headless benchmark on the VM as well, without budgets, so its
   `search_query` can be read beside Linux's: the same query on the same seed, the difference is the VM's disk and
   CPU, not the app. The tables go in the step summary.

A VM has no real GPU: an empty Kite took 270 to 690 ms (p50 to p95 across runs) to its first frame there, so its launch is recorded as
`kind=vm` without a budget, together with the steps before the first frame (`launch_main`, `launch_app`,
`launch_window`). The 150 ms budget, and the frame budgets of the keys (`search_keystroke`, the palette, the Agenda,
`mail_action`), apply on a Mac (`scripts/bench.sh --enforce`) and on layer 3, a self-hosted real Mac, which is not
set up yet: until then they are checked by hand with `scripts/bench.sh --search --enforce`.

Pull requests that only touch `apps/macos/**` skip the web jobs in `ci.yml` and need no `changelog.d` fragment; the
app's release notes go in `CHANGELOG.md` here.
