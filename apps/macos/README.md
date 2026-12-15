# Kite for macOS

A native Mac client for Kite in Rust on [GPUI](https://www.gpui.rs), Zed's UI framework. The plan, the budgets and
the roadmap are in `docs/macos-app/PLAN.md`. This is **phase 1, the foundation**: an empty app that starts fast, in the
glass design, with everything the next phases build on. It does not sign in or sync yet.

Apple silicon and macOS 14 or later only. The core crates also build and test on Linux, which is where CI runs them
first.

## Layout

```
apps/macos/
├─ Cargo.toml            the workspace (edition 2024); Cargo.lock is committed
├─ rust-toolchain.toml   the Rust that GPUI's Zed tag builds with
├─ deny.toml             licences, advisories and sources (cargo-deny)
├─ crates/
│  ├─ kite-core/         no UI: the store (rusqlite with bundled SQLite and FTS5, schema migrations), paths,
│  │                       timing log, reader HTML for the web view
│  ├─ kite-glass/        the design: colours, tokens.rs (generated from the web's glass.css), theme and the first
│  │                       kit parts in GPUI (sky, sheet, button, tag, key cap, empty state)
│  ├─ kite-mac/          the macOS glue behind the `Platform` trait: WKWebView and the Keychain (objc2)
│  └─ kite-bench/        seed, headless benchmark and report
├─ app/                  the binary: window, command registry, smoke run
├─ resources/            Info.plist and entitlements
└─ scripts/              bundle.sh, bench.sh, gen-tokens.mjs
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

`⌘K` is reserved for the command palette (phase 2), `⇧⌘L` switches between light and night, and `⌘Q` quits.

### Commands

Every command lives in one registry (`app/src/commands.rs`): an id (`view.toggle_appearance`), a name, an optional key,
a menu and a check for when it is available. Key bindings, the menu bar and the handlers are all made from it, so the
command palette can list every command later without wiring of its own. A new command is one entry there.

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
```

The UI-free half runs on any OS:

```sh
cargo run --release -p kite-bench --bin kite-seed -- --count 100000   # seed the benchmark database
cargo run --release -p kite-bench --bin kite-bench-core -- --enforce  # open, read, search; exit 1 over budget
cargo run --release -p kite-bench --bin kite-report                   # the table of everything recorded
```

Environment variables of the app: `KITE_DATA_DIR` (where it keeps its data; the default is
`~/Library/Application Support/Kite`), `KITE_BENCH_DIR`, `KITE_TIMINGS=1` (append measurements to `timings.csv`),
`KITE_QUIET=1`, `KITE_LAUNCH_KIND`, `KITE_AUTOQUIT=1` (quit after the first frame) and `KITE_SMOKE=1` (the smoke run:
keys, theme, the web view's first load; exits with the result).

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
   ones included), `Kite.app` bundled and signed ad hoc, the smoke run, and this build's launch against `main`'s on
   the same VM (fails on a regression of more than 25 %), with the tables in the step summary.

A VM has no real GPU: an empty Kite took 270 to 690 ms (p50 to p95 across runs) to its first frame there, so its launch is recorded as
`kind=vm` without a budget, together with the steps before the first frame (`launch_main`, `launch_app`,
`launch_window`). The 150 ms budget applies on a Mac (`scripts/bench.sh --enforce`) and on the self-hosted Mac mini of
layer 3, which comes with phase 3.

Pull requests that only touch `apps/macos/**` skip the web jobs in `ci.yml` and need no `changelog.d` fragment; the
app's release notes go in `CHANGELOG.md` here.
