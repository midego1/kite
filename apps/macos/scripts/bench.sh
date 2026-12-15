#!/usr/bin/env bash
# Measures Kite's launch: process start to the first frame on screen (metric launch_first_frame).
#
#   scripts/bench.sh                         20 launches of dist/Kite.app (kind=warm), then the table
#   scripts/bench.sh --runs 40 --kind ci     more launches, recorded as kind=ci (budget: 150 ms at p95; kind=vm has
#                                            none, for virtual Macs)
#   scripts/bench.sh --enforce               exit 1 when the launch is over its budget
#   scripts/bench.sh --compare BASE.app      alternate launches of BASE.app and dist/Kite.app and exit 1 when this
#                                            build is slower by more than 25 % and 1 ms at p95 (the CI comparison
#                                            with main; both run on the same machine, interleaved, so the VM's
#                                            noise hits both alike)
#   scripts/bench.sh --log FILE              keep the timing log there (with --compare, main's beside it as
#                                            FILE-base.csv)
#
# One launch before the measured ones warms the file cache and is not recorded. The window opens and closes by
# itself; do not touch the keyboard or mouse while it runs. Build the app first with scripts/bundle.sh.
set -euo pipefail
cd "$(dirname "$0")/.."

RUNS=20
KIND=warm
APP=dist/Kite.app
BASE=
LOG=
ENFORCE=()
while [ $# -gt 0 ]; do
	case "$1" in
	--runs) RUNS="$2"; shift 2 ;;
	--kind) KIND="$2"; shift 2 ;;
	--app) APP="$2"; shift 2 ;;
	--compare) BASE="$2"; shift 2 ;;
	--log) LOG="$2"; shift 2 ;;
	--enforce) ENFORCE=(--enforce); shift ;;
	*) echo "usage: scripts/bench.sh [--runs N] [--kind warm|ci|cold|vm] [--app PATH] [--compare BASE.app] [--log FILE] [--enforce]"; exit 2 ;;
	esac
done

TARGET_DIR="${CARGO_TARGET_DIR:-target}"
REPORT="$TARGET_DIR/release/kite-report"
if [ ! -x "$REPORT" ]; then
	cargo build --release --locked -p kite-bench --bin kite-report
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/kite-bench.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
LOG="${LOG:-$WORK/timings.csv}"
BASE_LOG="${LOG%.csv}-base.csv"

# Launches one app once with a watchdog, so a hang never blocks the script. $1: the app, $2: the log or "" for none.
launch() {
	local binary="$1/Contents/MacOS/Kite"
	local dir="$WORK"
	local timings=0
	if [ -n "$2" ]; then
		dir="$(dirname "$2")"
		timings=1
	fi
	# Each launch gets an empty data folder of its own, as a first start would, and writes its timing where asked.
	env KITE_DATA_DIR="$WORK/data" KITE_BENCH_DIR="$dir" KITE_TIMINGS="$timings" KITE_QUIET=1 \
		KITE_LAUNCH_KIND="$KIND" KITE_AUTOQUIT=1 "$binary" >/dev/null 2>&1 &
	local pid=$!
	( sleep 60; kill "$pid" 2>/dev/null ) &
	local watchdog=$!
	local status=0
	wait "$pid" || status=$?
	kill "$watchdog" 2>/dev/null || true
	wait "$watchdog" 2>/dev/null || true
	rm -rf "$WORK/data"
	if [ "$status" != 0 ]; then
		echo "Launch of $1 exited with $status"
		return 1
	fi
	sleep 0.5
}

# kite_core::paths::timings is <bench dir>/timings.csv, so each build writes into a folder of its own.
mkdir -p "$WORK/head" "$WORK/base"
HEAD_TMP="$WORK/head/timings.csv"
BASE_TMP="$WORK/base/timings.csv"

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
echo
"$REPORT" --log "$LOG" ${ENFORCE[@]+"${ENFORCE[@]}"}
if [ -n "$BASE" ]; then
	cp "$BASE_TMP" "$BASE_LOG"
	echo
	echo "This build against $BASE:"
	"$REPORT" --compare "$BASE_LOG" "$LOG"
fi
