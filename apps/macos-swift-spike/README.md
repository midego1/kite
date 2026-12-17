# Kite macOS spike: native Swift (SwiftUI + AppKit)

A prototype that first answered one question with numbers: **can a native Swift app hit the speed budgets from `docs/notes/macos-app-plan.md` (section 3)?** The Mac app now continues in Swift on top of it. Step 1 signs in to a real Kite and shows its mail, read only (see [Signing in and sync](#signing-in-and-sync)); without an account it runs on the generated demo mail as before, which is what the benchmarks measure.

This branch (`spike/macos-swift`) is never merged into `main`.

## What it does

- **Store:** SQLite through [GRDB](https://github.com/groue/GRDB.swift) 7.12, WAL, 64 MB page cache, memory-mapped reads. Tables shaped like Kite's data: `mailbox`, `message` (Kite statuses as folders: received, archived, sent, spam, trash), `body` (sanitized HTML or plain text), `conversation` (the materialised list row: newest date, count, unread count) and `message_fts` (FTS5, contentless, prefix indexes, diacritics folded).
- **Seeder:** 50,000 synthetic messages (deterministic, so every run has the same data) in 3 mailboxes (Personal, Support, Founders), threads of 1 to 6 messages, over the last two years. Personal mail with quoted replies, support tickets, newsletters (600 px table layouts with inline styles, remote hero and article images, a tracking pixel), receipts with line items, notifications. All names and domains are invented (`example.com`, `.org`, `.net`).
- **Window:** the glass layout, roughly: a dusk sky, a smoked rail (folders, mailboxes), a frosted list, a bright reader that is clear while nothing is open. System font for now, not Fira Sans.
- **List:** an `NSTableView` (cell reuse, fixed row heights, rows drawn directly, no text-field stacks) inside SwiftUI. It holds every conversation id of the folder (integers) and reads rows by page of 100 by primary key, reading the next pages ahead in the background. Read mark (ring, disc, or eighths for partly read), bold for unread, mailbox swatch and name.
- **Side by side (lanes):** `V` or the switch shows one lane per mailbox, each its own table, with "N unread" or "All read" in the head. Left and Right move between lanes.
- **Reader:** one warm `WKWebView`, created right after the first rows are drawn and reused for every conversation. JavaScript off, in-memory storage, and nothing remote loads: the document's Content-Security-Policy refuses every remote URL and a content rule list blocks http(s) as a second line. Earlier messages fold in `<details>`, the newest is open. Clicked links are cancelled.
- **Keys:** the same as the GPUI spike, handled in one place (`KeyBindings` in `KiteSpikeCore`, run by the app's key monitor before any view sees the key, so they work wherever the focus is: the list, the reader or a rail button).

  | Key | Does |
  |---|---|
  | `j` or `↓` | next conversation: selects it and opens it in the reader, like a reading pane (from nothing selected, the first) |
  | `k` or `↑` | previous conversation |
  | `Enter` | open the selected conversation, or the first one when none is selected |
  | `V` | switch between List and Side by side |
  | `←` / `→` | in Side by side, move to the previous or next lane |
  | `/` (also `⌘F`) | focus the search field |
  | `Esc` | in the search field: back to the list |
  | `Enter` | in the search field: back to the list and open the first result |
  | `F` | switch between the two search queries (below); `KITE_SPIKE_SEARCH=fast` or `scripts/bench.sh --fast-search` starts with the faster one |
  | `B` | run the scroll bench on the focused list |
  | `H` | hide or show the timing panel |
  | `⌘Q` | quit |

  Letters are not case sensitive (`Shift+J` is `j`). `⌘`, `⌃` and `⌥` combinations are left to the system and the menus, and while the search field has the keyboard everything but `Esc` and `Enter` is the field's own (a real text field here: caret, selection, paste and input methods work; `Esc` and `Enter` are left alone while an input method is composing). `⌘F` is the one extra: the Mac's key for search.
- **Optimistic read (demo data):** opening an unread conversation marks it read in the row at once; the write goes to SQLite in the background. Synced mail is not marked read yet (step 1 is read only).

## Signing in and sync

The prototype talks to Kite the way the Rust app on `main` does (`apps/macos/crates/kite-core`), ported to Swift in `KiteSpikeCore`:

- **Sign in:** **Sign in to Kite…** at the bottom of the rail (or in the window when there is no demo database). Type the address of your Kite (`kite.example.com`) or your email address on it (the app then looks at that domain and at `mail.<domain>`); the field keeps the address last signed in to, so it is typed once, and `KITE_SPIKE_SERVER=<address>` fills it for a test run. The app reads Kite's app resource metadata, registers itself as a public OAuth client, and opens Kite's own sign-in page in the system's web sign-in sheet (`ASWebAuthenticationSession`, OAuth 2.1 with PKCE, `docs/app-sign-in.md`). It asks only for **Read mail** (`mail:read`). The redirect `net.midego.kite.spike.swift:/oauth` brings the code back; the app keeps only the tokens, in the Keychain (service `net.midego.kite.spike.swift`, one item per server and user, readable on this Mac only once it was unlocked; in the data protection Keychain when the build is signed with a team identity, in the login Keychain for this ad hoc build), and renews the access token a minute before it runs out. `accounts.json` in the app's folder names the account (nothing secret), and its mail lives in `<app folder>/<account id>/mail.sqlite`. One account at a time: signing in again, as the same person or someone else, revokes the sign-in before on the server, and someone else's mail leaves the Mac.
- **Sign out:** at the bottom of the rail. It stops the sync, removes the tokens from the Keychain and the account's mail from the Mac at once, goes back to the demo data, and then revokes the refresh token on the server (best effort). Mail a sign-out could not remove (the app quit first) is removed at the next launch: an account folder that `accounts.json` no longer names.
- **Sync** (`SyncEngine`): the first sync reads the mailboxes, then the newest 100 conversations of every list, Inbox lists first, so the list fills after the second request. Older mail (up to 2,000 messages per list) and the bodies of the newest 500 messages follow in the background, one request at a time; opening a conversation fetches the bodies it lacks first and shows the preview with "Loading the message…" until they are in. Changes come from `Email/changes` with an `Email/get` of what was created and updated in the same request, page after page; when Kite cannot answer from the state (`cannotCalculateChanges`: a Kite whose change log is not there or not migrated yet, or a state from before a restore), the Mailbox states say which Kite mailboxes changed, as in the Rust app: only their lists' newest 200 are read again (older pages already held are kept), and the mail held beyond them is checked by id, 500 per list per sync, until every list is checked. When the states cannot be compared, every mailbox counts, and such a full check runs at most every 15 minutes; nothing is read in between. A failed request is tried again after 5 seconds, doubling to 5 minutes; a sign-in that is over shows **Sign in again** and keeps the cached mail on screen.
- **New mail:** the realtime socket (`/api/realtime` with the token) announces new mail and changes, and the app asks for them at once; while the socket is closed it checks every minute. Coming to the front and waking the Mac also check.
- **The reader** loads only its own documents: links, refreshes, forms and frames are cancelled, and the page's Content-Security-Policy also refuses forms and a base URL.
- **What the window shows:** each Kite mailbox is a mailbox in the rail and a lane in Side by side; Inbox, Archive, Sent, Spam and Trash are the folders. A conversation is one row per thread and folder, and the reader shows the whole thread. A sync keeps the selected conversation and the row at the top of the view where they were. Every key works as on the demo data.
- **Not yet:** marking read on the server, moving, flags, composing and sending; Drafts and own folders; Agenda and Drive.
- **Demo mode:** without an account the app runs on the demo database. `KITE_SPIKE_DEMO=1` (or `--demo`) runs it on the demo data also when an account is signed in; `scripts/bench.sh` and the CI scripted run always set it.

## The budgets and how each is measured

| Metric (in the table) | Budget | Measured from → to |
|---|---|---|
| `launch_first_rows (cold)` | ≤ 400 ms (p95) | the kernel creating the process → the first list row drawn with data. Cold means after `sudo purge` (file cache emptied) |
| `launch_first_rows (warm)` | ≤ 150 ms (p95) | the same, with the database already in the file cache |
| `thread_open_data` | ≤ 16 ms (p95) | selection → the thread's messages and bodies read and the HTML document built |
| `thread_open_rendered` | ≤ 50 ms (p95) | selection → WebKit reports the document loaded (`didFinish`) |
| `search_keystroke (auto)` / `(live)` | ≤ 30 ms (p95) | a keystroke → FTS5 query, list replaced and its visible rows drawn. `auto` is the scripted typing, `live` your own |
| `view_switch` | ≤ 100 ms (p95) | `V`, a folder or a mailbox → the new rows drawn |
| `scroll_fps (bench)` / `(live)` | ≥ 97 % of the display's refresh rate (p50) | a display link during the scroll; `bench` scrolls at 3,000 points a second for 5 s, `live` is your own trackpad scrolling |
| `scroll_worst_frame_ms` | ≤ 25 ms (p95) | the longest frame in a scroll |
| `scroll_hitch_pct` | ≤ 1 % (p50) | frames longer than 1.5 display intervals |

Every measurement goes to three places: an `os_signpost` interval (Instruments, Points of Interest, subsystem `net.midego.kite.spike`), a line in `~/Library/Application Support/KiteSpike/timings.csv`, and the small panel at the bottom right of the window (green within budget, orange over).

## Steps on your Mac

### 1. Prerequisites

- macOS 26 and Xcode 26 (the App Store version is fine). Check with `xcodebuild -version` and `swift --version` (Swift 6.2).
- If `xcodebuild -version` complains, run `sudo xcode-select -s /Applications/Xcode.app` once.
- A ProMotion display (MacBook Pro 14"/16" or a 120 Hz external display) for the 120 fps check. On a 60 Hz display the target is 60 fps.

### 2. Get the branch

```bash
git fetch origin spike/macos-swift
git switch spike/macos-swift
cd apps/macos-swift-spike
```

(For a branch under review, such as `feature/macos-swift-sync`, fetch and switch to that one instead.)

### 3. Build

```bash
swift build -c release
```

The first build downloads GRDB and takes a minute or two.

### 4. Seed 50,000 messages

```bash
swift run -c release kite-spike-seed
```

It writes `~/Library/Application Support/KiteSpike/spike.sqlite` (several hundred MB) and prints the time and size. Run it again to start over; `--count 100000` makes a bigger mailbox.

### 5. Run the benchmark (the numbers to send back)

```bash
scripts/bench.sh            # 5 warm launches + one scripted run, then the table
scripts/bench.sh --cold     # the same with cold launches (asks for your password for `sudo purge`)
```

The window opens and closes by itself several times; keep your hands off the keyboard and trackpad until the table prints (about two minutes). Plug the laptop in and close other heavy apps first.

### 6. Try it by hand

```bash
scripts/bundle.sh && open .build/KiteSpike.app
```

Scroll fast with the trackpad, hold `j` or `↓`, press `/` and type a search (`F` for the faster query), press `V`. Every action adds rows to the log. Then print the table for everything recorded so far:

To try it on your own mail, choose **Sign in to Kite…** at the bottom of the rail and type your Kite's address. The first time the app reads its token from the Keychain after a new build, macOS may ask for your login password (the build is signed ad hoc, so each build is a new app to the Keychain); choose **Always Allow**. Launches with an account add `data=account` to the launch timing, so they are told apart from the demo's.

Instead of building, you can download the app a pull request's CI run built: the run's artifact `kite-macos-swift-<short sha>` (kept 14 days) holds `KiteSpike.app`, ad hoc signed and not notarised, so open it the first time with right-click, **Open**.

```bash
swift run -c release kite-spike-report             # every run in the log
swift run -c release kite-spike-report --last 1    # only the last run
swift run -c release kite-spike-report --reset     # empty the log
```

For a deeper look, open Instruments (Xcode → Open Developer Tool → Instruments), choose **Time Profiler** or **Animation Hitches**, target `KiteSpike.app`, and look at the Points of Interest track.

## Two search queries

`F` switches between the same two queries as the GPUI spike. The default takes the 2,000 best FTS5 matches by `rank` (bm25), then the newest conversations among them. Ranking scores every match, and in this mail almost every match is a one- or two-letter prefix, so the first letters of a search are slow. The faster query takes the newest 2,000 matches by rowid, leaves out one-letter words and waits for a word of two letters before it searches (the list stays as it is until then). Both return the newest conversations first. Timings carry the kind `live` or `auto`, and `live-fast` or `auto-fast` for the faster query.

## Reading the table

```
Machine: cpu=Apple M3 Pro, display_hz=120, macos=26.1.0, memory_gb=36, model=Mac15,6
Dataset: 50000 messages, 21734 conversations
Runs: 6

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (warm) | 6 | 212 | 240 | 245 | ≤ 150 ms (p95) | FAIL |
| thread_open_rendered | 40 | 21.4 | 33.0 | 41.2 | ≤ 50 ms (p95) | pass |
...
```

(The numbers above are made up to show the format.) `n` is how many measurements, `p50` the median, `p95` the value 95 % of measurements stay under, `worst` the slowest (for fps: the lowest). The verdict compares the p95 (fps and hitches: the median) with the budget.

## What to send back

1. The output of `scripts/bench.sh` and of `scripts/bench.sh --cold` (the whole table, including the Machine line).
2. A few words on how it felt: scrolling, holding `j`, typing a search, switching with `V`. Anything that stuttered or flashed.
3. If something broke: the terminal output, and `~/Library/Application Support/KiteSpike/timings.csv`.

## Known limits of the spike

- The budgets are for the local-first read path only, which is what the UI touches in the real app; the benchmarks run on the demo data. Sync is read only: no compose, no moves, no flags.
- The reader renders every conversation in WebKit, also plain text; the real app would draw plain text natively and be faster there.
- The sky is static (no drifting fields or kite) so it does not skew the numbers; materials are `NSVisualEffectView` blending within the window, not yet Liquid Glass.
- Light theme only; system font instead of Fira Sans.
- One conversation lives in one folder (the seeder keeps replies with their thread); Kite's real grouping per folder is a little richer.
- The CI job (`.github/workflows/macos-swift-spike.yml`) builds, runs the smoke test and a scripted run on a GitHub macOS VM; its numbers are not meaningful (no GPU, no ProMotion) and only show that the app starts.

## Layout

```
Package.swift                 SwiftPM package, macOS 26, GRDB 7.12
Sources/KiteSpikeCore/        store, schema, generator, search query, timing log, results table; sign-in (OAuth, Keychain,
                              accounts.json), the JMAP client, the sync engine and its store writes, the realtime socket
Sources/KiteSpike/            the app: model, account (sign-in sheet, sync, socket), list (NSTableView), reader (WKWebView),
                              glass layout, HUD, scroll meter, scripted bench
Sources/KiteSpikeSeed/        kite-spike-seed
Sources/KiteSpikeReport/      kite-spike-report
Tests/KiteSpikeCoreTests/     smoke test (seed 600, list, thread, search, counts); sign-in, JMAP and sync against a fake Kite
scripts/bundle.sh             release build wrapped in .build/KiteSpike.app (ad-hoc signed)
scripts/bench.sh              launches plus the scripted run, then the table
```
