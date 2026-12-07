#!/usr/bin/env bash
# Proves that this spike and the Swift spike seed the same mail: compiles the Swift spike's generator (from
# origin/spike/macos-swift, without GRDB) with a small loop that hashes every generated field, runs the Rust
# generator's identical loop (kite-gpui-seed --fingerprint), and compares. Needs swiftc (Xcode) and git.
set -euo pipefail
cd "$(dirname "$0")/.."
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

git fetch -q origin spike/macos-swift
for file in Corpus HTMLBodies Models Generator; do
	git show "origin/spike/macos-swift:apps/macos-swift-spike/Sources/KiteSpikeCore/$file.swift" >"$WORK/$file.swift"
done
# Drop GRDB and the two functions that write to the database; makeThread and everything it calls stay as they are.
python3 - "$WORK/Generator.swift" <<'PY'
import sys
path = sys.argv[1]
src = open(path).read().replace("import GRDB\n", "")
def drop(src, marker):
	i = src.index(marker); k = src.index("{", i); depth = 0
	while True:
		depth += {"{": 1, "}": -1}.get(src[k], 0)
		if depth == 0: break
		k += 1
	return src[:i] + src[k + 1:]
open(path, "w").write(drop(drop(src, "public func seed("), "func insert("))
PY
cp scripts/fingerprint.swift "$WORK/main.swift"
swiftc -O -o "$WORK/fingerprint" "$WORK"/Corpus.swift "$WORK"/HTMLBodies.swift "$WORK"/Models.swift "$WORK"/Generator.swift "$WORK"/main.swift 2>/dev/null
SWIFT="$("$WORK/fingerprint" 50000 | sed 's/^swift //')"
RUST="$(cargo run -q --release --bin kite-gpui-seed -- --fingerprint | sed 's/^rust //')"
echo "Swift: $SWIFT"
echo "Rust:  $RUST"
if [ "$SWIFT" = "$RUST" ]; then echo "Same data."; else echo "DIFFERENT data."; exit 1; fi
