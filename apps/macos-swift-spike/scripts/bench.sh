#!/usr/bin/env bash
# Measures the spike and prints the results table.
#
#   scripts/bench.sh            5 warm launches, then one scripted run (thread opens, searches, view switches, scroll)
#   scripts/bench.sh --cold     the same, but each launch after `sudo purge` (empties the file cache; asks for your password)
#   scripts/bench.sh --runs 10  more launches
#   scripts/bench.sh --fast-search  the app runs the faster search query (key F in the window), as the GPUI spike does
#
# The app window opens and closes by itself; do not touch the keyboard or mouse while it runs. It always runs on the
# demo data (KITE_SPIKE_DEMO=1), also when an account is signed in.
set -euo pipefail
cd "$(dirname "$0")/.."

RUNS=5
KIND=warm
SEARCH=shared
while [ $# -gt 0 ]; do
	case "$1" in
	--runs) RUNS="$2"; shift 2 ;;
	--cold) KIND=cold; shift ;;
	--fast-search) SEARCH=fast; shift ;;
	*) echo "usage: scripts/bench.sh [--runs N] [--cold] [--fast-search]"; exit 2 ;;
	esac
done

DIR="${KITE_SPIKE_DIR:-$HOME/Library/Application Support/KiteSpike}"
if [ ! -f "$DIR/spike.sqlite" ]; then
	echo "No database in $DIR. Seed it first: swift run -c release kite-spike-seed"
	exit 1
fi

APP="$(scripts/bundle.sh | tail -n 1)"
BIN="$APP/Contents/MacOS/KiteSpike"
REPORT="$(swift build -c release --show-bin-path)/kite-spike-report"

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
	run_app env KITE_SPIKE_DEMO=1 KITE_SPIKE_LAUNCH_KIND="$KIND" KITE_SPIKE_AUTOQUIT=1 KITE_SPIKE_SEARCH="$SEARCH" "$BIN"
	sleep 1
done

echo "Scripted run: thread opens, searches, view switches, scroll bench (about a minute)"
run_app env KITE_SPIKE_DEMO=1 KITE_SPIKE_LAUNCH_KIND=warm KITE_SPIKE_AUTOBENCH=1 KITE_SPIKE_SEARCH="$SEARCH" "$BIN"

echo
"$REPORT" --last $((RUNS + 1))
