#!/usr/bin/env bash
# Measures the GPUI spike and prints the results table, in the same format as the Swift spike's scripts/bench.sh.
#
#   scripts/bench.sh                5 warm launches, one scripted run (thread opens, searches, view switches,
#                                   scroll bench), the headless database and search bench, then the table
#   scripts/bench.sh --cold         the same, but each launch after `sudo purge` (empties the file cache; asks for
#                                   your password)
#   scripts/bench.sh --webview      the build whose reader shows HTML in a WKWebView, as the Swift spike does
#   scripts/bench.sh --fast-search  the app runs the faster search query instead of the Swift spike's
#   scripts/bench.sh --runs 10      more launches
#
# The app window opens and closes by itself; do not touch the keyboard or mouse while it runs.
set -euo pipefail
cd "$(dirname "$0")/.."

RUNS=5
KIND=warm
FEATURES=()
SEARCH=shared
while [ $# -gt 0 ]; do
	case "$1" in
	--runs) RUNS="$2"; shift 2 ;;
	--cold) KIND=cold; shift ;;
	--webview) FEATURES=(--features webview); shift ;;
	--fast-search) SEARCH=fast; shift ;;
	*) echo "usage: scripts/bench.sh [--runs N] [--cold] [--webview] [--fast-search]"; exit 2 ;;
	esac
done

if [ "$(uname)" = Darwin ]; then
	DIR="${KITE_GPUI_SPIKE_DIR:-$HOME/Library/Application Support/KiteGpuiSpike}"
else
	DIR="${KITE_GPUI_SPIKE_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/kite-gpui-spike}"
fi
if [ ! -f "$DIR/spike.sqlite" ]; then
	echo "No database in $DIR. Seed it first: cargo run --release --bin kite-gpui-seed"
	exit 1
fi

echo "Building (release${FEATURES:+, webview})"
cargo build --release ${FEATURES[@]+"${FEATURES[@]}"}
BIN=target/release/kite-gpui-spike
REPORT=target/release/kite-gpui-report
CORE=target/release/kite-gpui-bench-core

# Runs the app with a watchdog, so a hang never blocks the script.
run_app() {
	"$@" >/dev/null 2>&1 &
	local pid=$!
	( sleep 120; kill "$pid" 2>/dev/null ) &
	local watchdog=$!
	wait "$pid" || true
	kill "$watchdog" 2>/dev/null || true
}

if [ "$KIND" = cold ]; then sudo -v; fi
for i in $(seq 1 "$RUNS"); do
	echo "Launch $i of $RUNS ($KIND)"
	if [ "$KIND" = cold ]; then sudo purge; sleep 2; fi
	run_app env KITE_SPIKE_LAUNCH_KIND="$KIND" KITE_SPIKE_AUTOQUIT=1 KITE_SPIKE_SEARCH="$SEARCH" "$BIN"
	sleep 1
done

echo "Scripted run: thread opens, searches, view switches, scroll bench (about a minute)"
run_app env KITE_SPIKE_LAUNCH_KIND=warm KITE_SPIKE_AUTOBENCH=1 KITE_SPIKE_SEARCH="$SEARCH" "$BIN"

echo "Headless run: database open, thread reads, search queries (no window)"
KITE_SPIKE_QUIET=1 "$CORE" >/dev/null

echo
"$REPORT" --last $((RUNS + 2))
