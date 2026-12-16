#!/usr/bin/env bash
# Measures Kite's launch: process start to the first frame on screen (metric launch_first_frame).
#
#   scripts/bench.sh                         build dist/Kite.app (scripts/bundle.sh), launch it 20 times (kind=warm),
#                                            then the table: p50 and p95 of the launch and of its steps
#   scripts/bench.sh --runs 40 --kind ci     more launches, recorded as kind=ci (budget: 150 ms at p95; kind=vm has
#                                            none, for virtual Macs)
#   scripts/bench.sh --enforce               exit 1 when the launch is over its budget
#   scripts/bench.sh --compare BASE.app      alternate launches of BASE.app and dist/Kite.app and exit 1 when this
#                                            build is slower by more than 25 % and 1 ms at p95 (the CI comparison
#                                            with main; both run on the same machine, interleaved, so the VM's
#                                            noise hits both alike)
#   scripts/bench.sh --base-seed BIN         with --compare: seed BASE.app's account with BASE's own kite-seed, so a
#                                            base that predates a cache migration opens its account too (without
#                                            it, both use this build's seed)
#   scripts/bench.sh --log FILE              keep the timing log there (with --compare, main's beside it as
#                                            FILE-base.csv)
#   scripts/bench.sh --no-build              launch the dist/Kite.app that is there (also implied by --app)
#   scripts/bench.sh --search                the search instead of the launch: on an account of 100,000 messages,
#                                            the app types the benchmark's queries a keystroke at a time and then
#                                            opens the command palette, then the Agenda on the seeded calendar
#                                            (5,000 events) and moves through its periods with its keys, then
#                                            stars, archives and takes back an Inbox conversation, then Drive: its
#                                            seeded folder of 10,000 items, sorted by each column, and Quick Look of
#                                            a downloaded file (KITE_BENCH_SEARCH=1), --runs times (default 3); it
#                                            prints the table, where the time of a keystroke goes, and the verdict:
#                                            search_keystroke, the key to the frame with its results, at p95 against
#                                            30 ms (PLAN.md 5.4, decision 1), the palette's frames against 8.3 ms,
#                                            the Agenda's and Drive's opening against 100 ms, a period's and a sort's
#                                            frame against 16 ms, a folder's against 50 ms, Quick Look's panel
#                                            against 100 ms (PLAN.md 7.6) and a triage key's frame against 8.3 ms
#                                            (PLAN.md 4.1). With --enforce it exits 1 when one is over.
#
# Needs only what scripts/bundle.sh needs (Xcode with its Metal toolchain, rustup) and nothing of CI. Every launch
# opens the same seeded account (kite-seed --account: 5,000 messages in its cache, no sign-in), so it records the
# first rows from the cache (launch_first_rows) as well as the first frame; the app reads no Keychain item while it
# benchmarks. One launch before the measured ones warms the file cache and is not recorded. The window opens and closes by itself; do not
# touch the keyboard or mouse while it runs.
set -euo pipefail
cd "$(dirname "$0")/.."

RUNS=
SEARCH=0
KIND=warm
APP=dist/Kite.app
BASE=
BASE_SEED=
LOG=
ENFORCE=()
BUILD=1
while [ $# -gt 0 ]; do
	case "$1" in
	--runs) RUNS="$2"; shift 2 ;;
	--kind) KIND="$2"; shift 2 ;;
	--app) APP="$2"; BUILD=0; shift 2 ;;
	--no-build) BUILD=0; shift ;;
	--compare) BASE="$2"; shift 2 ;;
	--base-seed) BASE_SEED="$2"; shift 2 ;;
	--log) LOG="$2"; shift 2 ;;
	--enforce) ENFORCE=(--enforce); shift ;;
	--search) SEARCH=1; shift ;;
	*) echo "usage: scripts/bench.sh [--runs N] [--kind warm|ci|cold|vm] [--app PATH] [--compare BASE.app] [--base-seed BIN] [--log FILE] [--enforce] [--no-build] [--search]"; exit 2 ;;
	esac
done
if [ "$SEARCH" = 1 ] && [ -n "$BASE" ]; then
	echo "--search measures this build alone; leave out --compare."
	exit 2
fi
if [ -z "$RUNS" ]; then
	if [ "$SEARCH" = 1 ]; then RUNS=3; else RUNS=20; fi
fi

if [ "$BUILD" = 1 ]; then
	scripts/bundle.sh
fi
if [ ! -x "$APP/Contents/MacOS/Kite" ]; then
	echo "No app at $APP; run scripts/bundle.sh (or leave out --no-build)."
	exit 1
fi
TARGET_DIR="${CARGO_TARGET_DIR:-target}"
REPORT="$TARGET_DIR/release/kite-report"
cargo build --release --locked --quiet -p kite-bench --bin kite-report --bin kite-seed

WORK="$(mktemp -d "${TMPDIR:-/tmp}/kite-bench.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
LOG="${LOG:-$WORK/timings.csv}"
BASE_LOG="${LOG%.csv}-base.csv"

# The account every launch opens, copied fresh for each (a launch may write to it).
COUNT=5000
if [ "$SEARCH" = 1 ]; then COUNT=100000; fi
KITE_DATA_DIR="$WORK/seed" "$TARGET_DIR/release/kite-seed" --account --count "$COUNT" >/dev/null
# A base build cannot open a cache from a newer schema (it would launch without mail), so it gets its own.
if [ -n "$BASE" ] && [ -n "$BASE_SEED" ]; then
	KITE_DATA_DIR="$WORK/seed-base" "$BASE_SEED" --account --count "$COUNT" >/dev/null
fi

# Launches one app once with a watchdog, so a hang never blocks the script. $1: the app, $2: the log or "" for none.
launch() {
	local binary="$1/Contents/MacOS/Kite"
	local dir="$WORK"
	local timings=0
	if [ -n "$2" ]; then
		dir="$(dirname "$2")"
		timings=1
	fi
	# Each launch gets its own copy of the seeded data folder, and writes its timing where asked.
	local seed="$WORK/seed"
	if [ "$1" = "$BASE" ] && [ -d "$WORK/seed-base" ]; then seed="$WORK/seed-base"; fi
	rm -rf "$WORK/data"
	cp -R "$seed" "$WORK/data"
	env KITE_DATA_DIR="$WORK/data" KITE_BENCH_DIR="$dir" KITE_TIMINGS="$timings" KITE_QUIET=1 \
		KITE_LAUNCH_KIND="$KIND" KITE_AUTOQUIT=1 KITE_BENCH_SEARCH="$SEARCH" "$binary" >"$WORK/app.log" 2>&1 &
	local pid=$!
	# Its output goes nowhere, so the sleep it leaves behind cannot hold a pipe the caller reads open.
	( sleep $((60 + 120 * SEARCH)); kill "$pid" 2>/dev/null ) >/dev/null 2>&1 &
	local watchdog=$!
	local status=0
	wait "$pid" || status=$?
	kill "$watchdog" 2>/dev/null || true
	wait "$watchdog" 2>/dev/null || true
	rm -rf "$WORK/data"
	if [ "$status" != 0 ]; then
		echo "Launch of $1 exited with $status; the end of its output:"
		tail -n 20 "$WORK/app.log"
		return 1
	fi
	# What the search benchmark said of a step it measured only in part (Quick Look that did not show, say).
	if [ "$SEARCH" = 1 ]; then grep '^\[kite\] search benchmark:' "$WORK/app.log" || true; fi
	sleep 0.5
}

# kite_core::paths::timings is <bench dir>/timings.csv, so each build writes into a folder of its own.
mkdir -p "$WORK/head" "$WORK/base"
HEAD_TMP="$WORK/head/timings.csv"
BASE_TMP="$WORK/base/timings.csv"

if [ "$SEARCH" = 1 ]; then
	echo "Warm-up search run (not recorded)"
	launch "$APP" ""
	for i in $(seq 1 "$RUNS"); do
		echo "Search run $i of $RUNS (kind=$KIND)"
		before=$(grep -c ',search_keystroke,' "$HEAD_TMP" 2>/dev/null || true)
		launch "$APP" "$HEAD_TMP"
		after=$(grep -c ',search_keystroke,' "$HEAD_TMP" 2>/dev/null || true)
		# A build that does not run the search benchmark launches and quits as usual: no search measured, no result.
		if [ "${after:-0}" -le "${before:-0}" ]; then
			echo "Run $i of $APP recorded no search_keystroke: it does not run the search benchmark (KITE_BENCH_SEARCH)."
			exit 1
		fi
	done
	cp "$HEAD_TMP" "$LOG"
	echo
	echo "search_keystroke: from a key typed into the search field to the frame that lists its results, on 100,000"
	echo "messages. palette_open and palette_filter: the command palette's first frame, and each filtering key's."
	echo "calendar_open and calendar_period: the Agenda's first frame with its week, and each period key's frame."
	echo "calendar_editor_open and calendar_write: the event editor's first frame, and ↩ to the frame showing the event."
	echo "mail_action: a triage key (s, e, ⌘Z) to the frame with the row changed or gone."
	echo "drive_open, drive_folder, drive_sort_frame and drive_quick_look: Drive's first frame with My Drive, the frame"
	echo "with its folder of 10,000 items, each sort's frame, and Quick Look's panel on screen."
	status=0
	"$REPORT" --log "$LOG" ${ENFORCE[@]+"${ENFORCE[@]}"} | tee "$WORK/report.txt" || status=$?
	echo
	echo "Where a keystroke's time goes (query_ms: the query on the search thread; query_cpu_ms: the CPU time in it, so"
	echo "the rest was the thread waiting; ready_ms: the key to the results on the UI thread, before the frame):"
	for part in query_ms query_cpu_ms ready_ms; do
		grep ',search_keystroke,' "$LOG" | sed -n "s/.*;$part=\([0-9.]*\).*/\1/p" | sort -g |
			awk -v part="$part" '{ v[NR] = $1 } END { if (NR) printf "  %s: n %d, p50 %.1f, p95 %.1f, worst %.1f\n", part, NR, v[int((NR + 1) * 0.5)], v[int(NR * 0.95 + 0.999)], v[NR] }'
	done
	echo
	echo "Verdict (PLAN.md 5.4, decision 1: the key to its results within 30 ms at p95 on a Mac; the palette within"
	echo "a frame at 120 Hz; PLAN.md 7.6: the Agenda and Drive within 100 ms, a period and a sort within two frames,"
	echo "the editor and a folder within 50 ms, a write within a frame, Quick Look within 100 ms; PLAN.md 4.1: a triage"
	echo "key within a frame at 120 Hz; a VM's frames say nothing of a Mac's, so kind=vm is information):"
	grep -E '^\| (search_keystroke|palette_open|palette_filter|calendar_open|calendar_period|calendar_editor_open|calendar_write|mail_action|drive_open|drive_folder|drive_sort_frame|drive_quick_look) ' "$WORK/report.txt" |
		awk -F'|' '{ for (i = 2; i <= NF; i++) gsub(/^ +| +$/, "", $i); printf "  %s: p95 %s ms, budget %s: %s\n", $2, $5, $7, $8 }'
	exit "$status"
fi

echo "Warm-up launch (not recorded)"
launch "$APP" ""
if [ -n "$BASE" ]; then launch "$BASE" ""; fi

for i in $(seq 1 "$RUNS"); do
	echo "Launch $i of $RUNS (kind=$KIND)"
	if [ -n "$BASE" ]; then
		# Alternate which goes first, so neither always follows the other.
		if [ $((i % 2)) = 0 ]; then
			launch "$BASE" "$BASE_TMP"
			launch "$APP" "$HEAD_TMP"
		else
			launch "$APP" "$HEAD_TMP"
			launch "$BASE" "$BASE_TMP"
		fi
	else
		launch "$APP" "$HEAD_TMP"
	fi
done

cp "$HEAD_TMP" "$LOG"
# Every launch opens the seeded account: one that drew no rows opened nothing (a cache it could not read), and its
# first frame would be an empty window's, which says nothing.
if ! grep -q ',launch_first_rows,' "$LOG"; then
	echo "This build launched without the seeded account's mail (no launch_first_rows): its timings mean nothing."
	exit 1
fi
if [ -n "$BASE" ] && ! grep -q ',launch_first_rows,' "$BASE_TMP"; then
	echo "$BASE launched without the seeded account's mail (an older schema? see --base-seed): no comparison."
	exit 1
fi
echo
echo "Steps, in ms since the process started: launch_main (main runs), launch_app (GPUI is ready),"
echo "launch_window (the window exists), launch_first_frame (the first frame is on screen; the budget)."
"$REPORT" --log "$LOG" ${ENFORCE[@]+"${ENFORCE[@]}"}
if [ -n "$BASE" ]; then
	cp "$BASE_TMP" "$BASE_LOG"
	echo
	echo "This build against $BASE:"
	"$REPORT" --compare "$BASE_LOG" "$LOG"
fi
