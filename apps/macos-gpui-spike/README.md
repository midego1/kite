# Kite macOS spike: Rust + GPUI

A throwaway prototype that answers one question with numbers: **can a Rust app on GPUI (Zed's UI framework) hit the speed budgets from `docs/notes/macos-app-plan.md` (section 3)?** It is the second of two spikes. The first is native Swift (`spike/macos-swift`, `apps/macos-swift-spike/`). Both measure the same things on the same synthetic mail and print the same table, and the stack is picked on the results.

This branch (`spike/macos-gpui`) is never merged. Nothing here talks to a server: all mail comes from a local generator.

## What it does

- **Store:** SQLite through [rusqlite](https://github.com/rusqlite/rusqlite) 0.32 with bundled SQLite 3.46 (FTS5 compiled in), so macOS and Linux run the same engine. Same schema, pragmas (WAL, 64 MB page cache, 256 MB memory-mapped reads) and SQL as the Swift spike: `mailbox`, `message` (Kite statuses as folders), `body`, `conversation` (the materialised list row) and `message_fts` (contentless FTS5, prefix indexes, diacritics folded).
- **Seeder:** the same 50,000 synthetic messages as the Swift spike. `core/src/generator.rs` is a line-by-line port of `Generator.swift`: same seed, same random calls in the same order, same word lists and HTML. `scripts/same-data.sh` compiles the Swift generator and hashes every generated field on both sides. Both print `messages=50000 threads=24907 fnv=6c4d7e54320d40ae`. Only the dates move with the clock, as they do in Swift.
- **Window:** [GPUI](https://www.gpui.rs) pinned to Zed's `v1.31.0` tag (`d62d34e7670e83f6972ce583a54530bab66e8d9e`). The glass layout, roughly: a sky (gradients), a smoked rail, a frosted list and a bright reader that is clear while nothing is open. These are translucent fills, not blur (see the comparison below). The system font is used, as in the Swift spike.
- **List:** GPUI's `uniform_list`. Each frame builds only the visible rows, which have a fixed height of 66 px. The list holds every conversation id of the folder. It reads rows by page of 100 by primary key when the list asks for them, with one page read ahead, on the UI thread (a page takes a fraction of a millisecond). Rows show the read mark, bold for unread, the mailbox swatch and name, and the thread count.
- **Side by side (lanes):** `V` or the switch in the rail shows one lane per mailbox, each with its own list and "N unread" or "All read" in the head. `←`/`→` move between lanes.
- **Reader:** two builds.
  - The default build draws the conversation **natively** in GPUI. Plain text is shown as it is. HTML is shown simplified: paragraphs, headings, quotes, table rows on one line, link text, and a placeholder for each image. Remote images are never loaded. Earlier messages are folded to one line (click to unfold) and the newest is open.
  - The `webview` build (`--features webview`) shows the conversation in **one WKWebView** composited into the GPUI window with `gpui::NativeView`. It loads the Swift spike's HTML document: earlier messages in `<details>`, JavaScript off, a non-persistent data store, and a Content-Security-Policy that refuses every remote load. This is the reader to compare with the Swift spike.
- **Keys:**
  - `j`/`k` (and the arrows) move through the list and open the conversation, like a reading pane. `Enter` opens.
  - `V` switches between List and Side by side.
  - `/` focuses search; `Esc` leaves it, `Backspace` deletes, `Enter` opens the first result.
  - `F` switches between the two search queries (below). `B` runs the scroll bench on the focused list. `H` hides the timing panel. `⌘Q` quits.
- **Optimistic read:** opening an unread conversation marks it read in the row at once. The write goes to SQLite on a writer thread.
- **Search field:** minimal. It takes typed characters only: no IME, selection, paste or caret movement. GPUI has no text field of its own (Zed has its own editor), so the real app would need one. See below.

## The budgets and how each is measured

| Metric (in the table) | Budget | Measured from → to | Same as Swift? |
|---|---|---|---|
| `launch_first_rows (cold)` / `(warm)` | ≤ 400 / ≤ 150 ms (p95) | the kernel creating the process (`proc_pidinfo`) → the frame with the first list rows painted. Cold means after `sudo purge` | yes |
| `thread_open_data (native)` / `(webview)` | ≤ 16 ms (p95) | selection → the thread's messages and bodies read, and the reader content built (native: text blocks; webview: the HTML document) | yes |
| `thread_open_rendered (native)` | ≤ 50 ms (p95) | selection → the frame with the reader painted | GPUI's own path |
| `thread_open_rendered (webview)` | ≤ 50 ms (p95) | selection → WebKit reports the document loaded (`didFinishNavigation`) | yes |
| `search_keystroke (auto)` / `(live)` | ≤ 30 ms (p95) | a keystroke → FTS5 query, list replaced and the frame with its rows painted. `-fast` is added to the kind with the faster query | stricter: Swift's clock stops when the list's data is replaced, before drawing |
| `view_switch` | ≤ 100 ms (p95) | `V`, a folder or a mailbox → the frame with the new rows painted | yes |
| `scroll_fps (bench)` / `(live)` | ≥ 97 % of the display's refresh rate (p50) | one GPUI next-frame callback per display refresh (paced by `CAMetalDisplayLink` on macOS 14 and later) while scrolling. `bench` scrolls 3,000 points a second for 5 s; `live` is your own trackpad scrolling, measured until 250 ms after the last scroll event | yes |
| `scroll_worst_frame_ms` | ≤ 25 ms (p95) | the longest frame in a scroll | yes |
| `scroll_hitch_pct` | ≤ 1 % (p50) | frames longer than 1.5 display intervals | yes |
| `db_open_first_screen (headless)` | info | open the database, read the mailboxes, the Inbox ids and the first 60 rows (no window) | GPUI spike only |
| `thread_open_data (headless-…)` / `view_switch (headless)` | as above | the data half of those metrics, without a window | GPUI spike only |
| `search_query (headless)` / `(headless-fast)` | ≤ 30 ms (p95) | the FTS5 query alone, per keystroke, for five searches typed letter by letter | GPUI spike only |

GPUI has its own frame limiter, on by default: a window that is not the key window, or any window while macOS is in Low Power Mode (often on by itself on battery), gets at most one frame per 33.3 ms, and serious thermal pressure caps it at 60 fps. On a 120 Hz display that is exactly every fourth refresh: 30.0 fps, a 33.4 ms worst frame and 100 % hitches. GPUI lifts the inactive-window cap while input arrives at a high rate (at least 60 events a second that change the window, and for a second after), so live trackpad scrolls were only ever hit by the Low Power Mode cap; the scripted bench scrolls without input events, so both caps applied to it. The Swift spike's display link has no such cap, so the spike turns all three off (`WindowOptions` in `app/src/main.rs`) and measures the display's own rate. The Machine line and every scroll row in `timings.csv` record `window_key`, `low_power` and `thermal`, so a throttled run can be told apart from a slow one. The headless bench has no display: its Machine line says `headless=1`, and the table shows the Machine line of a windowed run, with its `display_hz`.

"Painted" means the frame that shows the result has been drawn. The window's last element is a paint hook that runs after the list rows and the reader were painted, and the frame is presented within the same display refresh. The Swift spike stops its clock when a table cell draws, which is the same moment.

Every measurement goes to three places: a line on standard output, a line in `~/Library/Application Support/KiteGpuiSpike/timings.csv` (the Swift spike's format), and the small panel at the bottom right of the window (green within budget, orange over). GPUI has no `os_signpost` intervals, so for Instruments use **Time Profiler** on the binary.

### Two search queries

The Swift spike's query takes the 2,000 best FTS5 matches by `rank` (bm25), then the newest conversations among them. Ranking scores every match, and in this mail almost every message matches the first letter or two: "r" matches 49,465 of 50,000 messages. That query is what the app runs by default, so the tables of the two spikes compare.

The faster query (`F`, or `scripts/bench.sh --fast-search`) does two things:

- It takes the newest 2,000 matches by rowid instead of the best 2,000 by rank.
- It waits for a second letter before it searches, and leaves out one-letter words. A one-letter prefix is not in the prefix index (`prefix = '2 3'`), so it walks most of the vocabulary.

The results are still newest first. This is a finding for both stacks, since it is the same SQL in the same engine (see the Linux numbers).

## Steps on your Mac

### 1. Prerequisites

- macOS 26 and Xcode 26, as for the Swift spike. Check with `xcodebuild -version`. If it complains, run `sudo xcode-select -s /Applications/Xcode.app` once.
- **The Metal toolchain**, which Xcode 26 no longer installs by default. GPUI compiles its shaders at build time:

  ```bash
  xcodebuild -downloadComponent MetalToolchain
  ```

  If that fails, run `xcodebuild -runFirstLaunch` and try again.
- **Rust**, through rustup:

  ```bash
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
  ```

  `rust-toolchain.toml` pins Rust 1.100.1 (Zed v1.31.0 builds with 1.100.0), and rustup installs it on the first `cargo` command.
- A ProMotion display (MacBook Pro 14"/16" or a 120 Hz external display) for the 120 fps check. On a 60 Hz display the target is 60 fps.

### 2. Get the branch

```bash
git fetch origin spike/macos-gpui
git switch spike/macos-gpui
cd apps/macos-gpui-spike
```

### 3. Build

```bash
cargo build --release
```

The first build clones Zed's repository for GPUI (about 1 GB, cached in `~/.cargo/git`) and compiles a few hundred crates. On an M-series Mac, allow 5 to 10 minutes. Later builds take seconds.

### 4. Seed 50,000 messages

```bash
cargo run --release --bin kite-gpui-seed
```

It writes `~/Library/Application Support/KiteGpuiSpike/spike.sqlite` (about 220 MB, a few seconds) and prints the time and size. This is a separate folder from the Swift spike's, so the two never overwrite each other. Run it again to start over; `--count 100000` makes a bigger mailbox.

Optionally, prove that it is the Swift spike's data. This compiles the Swift generator with `swiftc` and compares hashes:

```bash
scripts/same-data.sh
```

### 5. Run the benchmark (the numbers to send back)

```bash
scripts/bench.sh                # 5 warm launches, one scripted run, the headless bench, then the table
scripts/bench.sh --cold         # the same with cold launches (asks for your password for `sudo purge`)
scripts/bench.sh --webview      # the build whose reader is a WKWebView, like the Swift spike's
```

The scripted run is the Swift spike's, step for step: 40 conversations opened one after another, five searches typed a letter at a time, six switches between List and Side by side, and the scroll bench in the list and in a lane.

The window opens and closes by itself several times. Keep your hands off the keyboard and trackpad until the table prints (about two minutes each). Plug the laptop in and close other heavy apps first.

### 6. Try it by hand

```bash
cargo run --release --bin kite-gpui-spike                      # native reader
cargo run --release --features webview --bin kite-gpui-spike   # WKWebView reader
```

Scroll fast with the trackpad, hold `j`, press `/` and type a search, press `F` and type it again, press `V`. Every action adds rows to the log. Then print the table for everything recorded so far:

```bash
target/release/kite-gpui-report             # every run in the log
target/release/kite-gpui-report --last 1    # only the last run
target/release/kite-gpui-report --reset     # empty the log
```

## Reading the table

The format is the Swift spike's. `n` is how many measurements there are and `p50` is the median. `p95` is the value 95 % of measurements stay under, and `worst` is the slowest (for fps, the lowest). The verdict compares the p95 with the budget; for fps and hitches it compares the median. The `Machine` line includes `stack=gpui`, so tables cannot be mixed up.

### Linux numbers (headless: store and search only)

There is no Mac here, so these are the parts that do not draw. They were measured on the development server (AMD EPYC 9634 VM, 8 cores, Linux 6.12) with `kite-gpui-bench-core --rounds 3`. An M-series core is usually as fast or faster for this.

50,000 messages (24,907 conversations, 220 MB):

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| thread_open_data (headless-html) | 600 | 0.0 | 0.1 | 0.1 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (headless-native) | 600 | 0.1 | 0.1 | 0.2 | ≤ 16.0 ms (p95) | pass |
| view_switch (headless) | 60 | 0.2 | 1.4 | 1.7 | ≤ 100 ms (p95) | pass |
| db_open_first_screen (headless) | 60 | 1.6 | 2.6 | 3.5 | – | info |
| search_query (headless) | 165 | 20.8 | 65.9 | 103 | ≤ 30.0 ms (p95) | FAIL |
| search_query (headless-fast) | 165 | 2.7 | 3.9 | 4.3 | ≤ 30.0 ms (p95) | pass |

100,000 messages (49,946 conversations, 432 MB; the plan's budgets are for 100,000):

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| thread_open_data (headless-html) | 600 | 0.0 | 0.0 | 0.1 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (headless-native) | 600 | 0.0 | 0.1 | 0.2 | ≤ 16.0 ms (p95) | pass |
| view_switch (headless) | 60 | 0.2 | 1.7 | 2.5 | ≤ 100 ms (p95) | pass |
| db_open_first_screen (headless) | 60 | 2.8 | 3.4 | 3.9 | – | info |
| search_query (headless) | 165 | 38.9 | 145 | 186 | ≤ 30.0 ms (p95) | FAIL |
| search_query (headless-fast) | 165 | 3.3 | 5.3 | 6.1 | ≤ 30.0 ms (p95) | pass |

The store is not the bottleneck anywhere except the shared search query. The first one or two letters of a search cost 50 to 170 ms, because bm25 ranks tens of thousands of matches. Expect the Swift spike's `search_keystroke` to show the same, since it runs the same SQL.

## What to send back

1. The output of `scripts/bench.sh`, `scripts/bench.sh --cold` and `scripts/bench.sh --webview`: the whole table, including the Machine line.
2. A few words on how it felt: scrolling, holding `j`, typing a search (with `F` on and off), switching with `V`, the look of the glass without blur. Mention anything that stuttered or flashed.
3. If something broke: the terminal output (for a build error, the whole error) and `~/Library/Application Support/KiteGpuiSpike/timings.csv`.

## HTML mail: the gap, and what the real app would do

GPUI has no HTML engine and no web view of its own. At the pinned version it has `gpui::NativeView`, a platform view composited into the GPUI window. It works on macOS only. Zed's own example shows a live WKWebView with keyboard focus handed back and forth. The `webview` build uses it, so on macOS HTML mail can be rendered by WebKit just as in the Swift app. The honest caveats:

- `NativeView` is new in GPUI and has few users so far. A native view is treated as opaque, and GPUI's opacity and transforms do not apply to it. The webview build has the same frosting problem as any opaque view: the reader cannot be translucent glass around the HTML.
- Link clicks: the spike makes links inert with CSS instead of a `decidePolicyFor` delegate. The content rule list that the Swift spike adds as a second line of defence is not there; the Content-Security-Policy alone blocks remote loads.
- Every WebKit feature (delegates, content rules, find in page, printing, the image proxy) is Objective-C glue written by hand through `objc2`, where Swift calls WebKit directly.

The default build's simplified native rendering is fine for plain text and personal mail, and it is the fastest path. It cannot show a newsletter or a receipt the way the sender laid it out: no layout, colours, tables as grids or images. Other options were considered and not built:

- A Rust HTML renderer painting into GPUI (Blitz: Stylo plus Taffy, from DioxusLabs; or litehtml) is too young for real-world mail.
- An offscreen WKWebView snapshot drawn as an image would lose selection, links and accessibility.

The recommendation, if GPUI were picked: **WKWebView through NativeView for HTML, native GPUI text for plain mail**. That is the same split the plan proposes for Swift.

## Compared with native Swift: what this stack gives up

- **HTML mail:** as above. It works through NativeView on macOS, but only with hand-written WebKit glue and an opaque reader.
- **Native materials and Liquid Glass:** GPUI draws the whole window itself in one Metal layer.
  - There is no `NSVisualEffectView` vibrancy and no blur of what is behind a sheet inside the window. The glass here is translucent colour over a painted sky.
  - `WindowBackgroundAppearance::Blurred` blurs the desktop behind the window, which is not the design.
  - Liquid Glass (`glassEffect`, macOS 26) is out of reach. Putting an `NSVisualEffectView` under the rail as a NativeView might give a material, but it was not tried, and native views are composited beneath GPUI content as opaque views.
  - System appearance changes, accent colour and Increase Contrast all have to be wired by hand.
- **Accessibility:** GPUI now has AccessKit-based accessibility, with roles, labels and actions on elements (Zed's `a11y` example). But every element needs them set by hand; nothing comes for free as it does with AppKit controls. The spike sets none, and its VoiceOver quality against `NSTableView` is unknown.
- **Text input:** there is no `NSTextField` or `NSTextView`. A compose window and even a search field need a text editor built on GPUI's input handler: IME, spell checking, autocorrect, text substitutions, Services and dictation. Zed has one, but it is a code editor. The plan's rich-text composer (`NSTextView` to HTML) has no GPUI equivalent.
- **Platform integration:** Quick Look, Share, Services, Spotlight, Handoff, notifications, the Dock badge, Sparkle and Keychain are all reachable from Rust through `objc2`. Each one is glue that Swift does not need. Menus and key bindings are native in GPUI.
- **Stability of the framework:** GPUI is pre-1.0 and changes with Zed's needs. Its API moved substantially across 2026: the platform split into `gpui_platform`, `gpui_macos` and others, and `NativeView` and AccessKit were added. The spike pins one Zed tag, and every bump is a migration. Documentation is thin, and Zed's code is the reference.
- **What it gives in return:**
  - A UI drawn on the GPU by construction, with no layout engine of the platform's in the way.
  - One language for the UI and a Rust core that also builds on Linux. This spike's store, generator and search run and are tested on the Linux server.
  - A possible path to iOS: Zed's tree has a `gpui_ios` backend, which was not evaluated.
  - The option to share a Rust mail engine, as Mailflare does with `mailflare-core`. The plan argues against needing that.

## Known limits of the spike

- There is no network, sync, compose or accounts. The budgets are for the local-first read path only, which is what the UI touches in the real app.
- The sky is static gradients, with no drifting fields or kite, so it does not skew the numbers. There is no blur and no light/dark switch.
- Search is the minimal field described above.
- The list reads row pages on the UI thread; the Swift spike reads ahead in the background. Both are well under a millisecond per page.
- One conversation lives in one folder, as in the Swift spike.
- CI (`.github/workflows/macos-gpui-spike.yml`, on `spike/macos-gpui*` pushes) only builds and checks the app on a GitHub-hosted macOS VM and runs a short informative scripted run. The VM has no real GPU or ProMotion, so the numbers to compare still come from a real Mac.

## Linux (for development only)

The store, generator, report and headless bench build and run anywhere:

```bash
cargo run --release --bin kite-gpui-seed
cargo run --release --bin kite-gpui-bench-core
cargo test -p kite-spike-core
```

The app type-checks on Linux with GPUI's X11 and Wayland backends. Without the fontconfig development package, tell the fontconfig crate to load the library at run time:

```bash
RUST_FONTCONFIG_DLOPEN=1 cargo check --workspace
```

## Layout

```
Cargo.toml                    workspace (release profile: thin LTO, line tables for profiling)
rust-toolchain.toml           Rust 1.100.1
core/                         kite-spike-core, no UI
  src/store.rs                rusqlite store: list ids, row pages, thread, search (shared and fast), counts, mark read
  src/schema.rs               the Swift spike's schema and FTS5 expression
  src/generator.rs            the Swift spike's generator, ported; fingerprint
  src/corpus.rs, html_bodies.rs, random.rs   its word lists, HTML bodies and SplitMix64
  src/reader_text.rs          stored HTML or text → blocks for the native reader
  src/thread_html.rs          the Swift spike's reader document, for the webview build
  src/timing.rs, results.rs   metrics, budgets, timings.csv, the results table
  src/bin/                    kite-gpui-seed, kite-gpui-report, kite-gpui-bench-core
app/                          kite-gpui-spike, the GPUI window
  src/spike.rs                the view: rail, list, lanes, reader, HUD, keys, search
  src/source.rs               a list's ids and row pages
  src/instruments.rs          probes, the paint hook, the HUD values
  src/meter.rs                scroll meter and bench
  src/autobench.rs            the scripted run
  src/webkit.rs, webview.rs   WKWebView through objc2 and NativeView (macOS, --features webview)
scripts/bench.sh              launches, the scripted run and the headless bench, then the table
scripts/same-data.sh          proves both spikes seed identical mail (needs swiftc)
```
