#!/usr/bin/env bash
# Puts dist/Kite.app in a compressed disk image, dist/Kite-<version>.dmg, beside a link to /Applications to drag it
# onto, then checks the image the way a person opens it: it verifies, mounts read-only, and the app inside still
# passes `codesign --verify` (docs/macos-release.md).
#
#   scripts/dmg.sh               the image unsigned, as pull requests make it (a dry run of the release's)
#   scripts/dmg.sh <identity>    the image signed with a Developer ID Application identity, ready to notarise
#
# The app is copied with ditto, so its signature and a stapled ticket go into the image unchanged.
set -euo pipefail
cd "$(dirname "$0")/.."

IDENTITY="${1:-}"
APP=dist/Kite.app
if [ ! -d "$APP" ]; then
	echo "No app at $APP; run scripts/bundle.sh first."
	exit 1
fi
VERSION="$(sed -n '/^\[workspace.package\]/,/^\[/s/^version = "\(.*\)"/\1/p' Cargo.toml)"
DMG="dist/Kite-$VERSION.dmg"

WORK="$(mktemp -d)"
MOUNT="$WORK/mount"
ATTACHED=0
cleanup() {
	if [ "$ATTACHED" = 1 ]; then
		hdiutil detach -quiet -force "$MOUNT" || true
	fi
	rm -rf "$WORK"
}
trap cleanup EXIT

mkdir -p "$WORK/stage" "$MOUNT"
ditto "$APP" "$WORK/stage/Kite.app"
ln -s /Applications "$WORK/stage/Applications"
rm -f "$DMG"
hdiutil create -quiet -volname Kite -srcfolder "$WORK/stage" -format ULFO -ov "$DMG"
if [ -n "$IDENTITY" ]; then
	codesign --force --sign "$IDENTITY" --timestamp "$DMG"
	codesign --verify --strict --verbose=2 "$DMG"
fi

hdiutil verify -quiet "$DMG"
hdiutil attach -quiet -nobrowse -readonly -noautoopen -mountpoint "$MOUNT" "$DMG"
ATTACHED=1
codesign --verify --strict --deep --verbose=2 "$MOUNT/Kite.app"
if [ "$(readlink "$MOUNT/Applications")" != /Applications ]; then
	echo "The image has no link to /Applications."
	exit 1
fi
hdiutil detach -quiet "$MOUNT"
ATTACHED=0
echo "Made $DMG ($(du -h "$DMG" | cut -f1), $([ -n "$IDENTITY" ] && echo "signed" || echo "unsigned"))."
