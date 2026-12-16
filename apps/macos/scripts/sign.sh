#!/usr/bin/env bash
# Signs dist/Kite.app with the hardened runtime and the app's entitlements (docs/macos-release.md).
#
#   scripts/sign.sh               ad hoc, as bundle.sh does for every local and pull request build
#   scripts/sign.sh <identity>    a Developer ID Application identity in the keychain, with a secure timestamp
#
# The identity is the certificate's name ("Developer ID Application: Name (TEAMID)") or its SHA-1 hash, as
# `security find-identity -v -p codesigning` lists them. Code nested in the bundle (Sparkle's framework and its
# helpers) is signed first, from the inside out; `codesign --deep` is not used, because it would give everything the
# app's entitlements.
# KITE_APP names another bundle than dist/Kite.app.
set -euo pipefail
cd "$(dirname "$0")/.."

IDENTITY="${1:--}"
APP="${KITE_APP:-dist/Kite.app}"
if [ ! -d "$APP" ]; then
	echo "No app at $APP; run scripts/bundle.sh first."
	exit 1
fi

if [ "$IDENTITY" = "-" ]; then
	TIMESTAMP=--timestamp=none
else
	TIMESTAMP=--timestamp
fi

# Sparkle's helpers, then the framework, each with the hardened runtime and no entitlements of their own (as
# Sparkle's documentation signs them for an app outside the sandbox), then the app around them.
FRAMEWORK="$APP/Contents/Frameworks/Sparkle.framework"
if [ -d "$FRAMEWORK" ]; then
	for nested in "$FRAMEWORK/Versions/B/Autoupdate" "$FRAMEWORK/Versions/B/Updater.app"; do
		codesign --force --sign "$IDENTITY" --options runtime "$TIMESTAMP" "$nested"
	done
	codesign --force --sign "$IDENTITY" --options runtime "$TIMESTAMP" "$FRAMEWORK"
fi
codesign --force --sign "$IDENTITY" --options runtime --entitlements resources/Kite.entitlements "$TIMESTAMP" "$APP"
codesign --verify --strict --deep --verbose=2 "$APP"

if [ "$IDENTITY" != "-" ]; then
	# What notarisation asks of the signature: a Developer ID Application certificate, the hardened runtime and a
	# secure timestamp. Checked here so a wrong certificate fails before the upload, with a plain reason.
	DETAILS="$(codesign --display --verbose=4 "$APP" 2>&1)"
	if ! grep -q "^Authority=Developer ID Application:" <<<"$DETAILS"; then
		echo "$APP is not signed with a Developer ID Application certificate."
		exit 1
	fi
	if ! grep -q "^Timestamp=" <<<"$DETAILS"; then
		echo "$APP has no secure timestamp; notarisation would refuse it."
		exit 1
	fi
	if ! grep -Eq "flags=0x[0-9a-f]*\(runtime\)" <<<"$DETAILS"; then
		echo "$APP is not signed with the hardened runtime."
		exit 1
	fi
fi
echo "Signed $APP ($([ "$IDENTITY" = "-" ] && echo "ad hoc" || echo "Developer ID"))."
