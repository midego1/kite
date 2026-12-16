#!/usr/bin/env bash
# Notarises a Developer ID-signed Kite.app or disk image with Apple's notary service, staples the ticket to it and
# asks Gatekeeper for its verdict (docs/macos-release.md).
#
#   scripts/notarize.sh dist/Kite.app          the app goes up as a zip; the ticket is stapled to the app itself
#   scripts/notarize.sh dist/Kite-1.0.0.dmg
#
# Needs an App Store Connect API key: APPLE_API_KEY_PATH (the .p8 file), APPLE_API_KEY_ID and APPLE_API_ISSUER_ID.
# None of them is printed. A refused submission prints Apple's log, which names each problem, and fails.
set -euo pipefail
cd "$(dirname "$0")/.."

TARGET="${1:-}"
if [ -z "$TARGET" ] || [ ! -e "$TARGET" ]; then
	echo "usage: scripts/notarize.sh <Kite.app | file.dmg>"
	exit 2
fi
for name in APPLE_API_KEY_PATH APPLE_API_KEY_ID APPLE_API_ISSUER_ID; do
	if [ -z "${!name:-}" ]; then
		echo "$name is not set (docs/macos-release.md)."
		exit 1
	fi
done
if [ ! -s "$APPLE_API_KEY_PATH" ]; then
	echo "APPLE_API_KEY_PATH names no key file."
	exit 1
fi
KEY=(--key "$APPLE_API_KEY_PATH" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER_ID")

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
case "$TARGET" in
*.app)
	UPLOAD="$WORK/$(basename "$TARGET" .app).zip"
	ditto -c -k --keepParent "$TARGET" "$UPLOAD"
	;;
*.dmg) UPLOAD="$TARGET" ;;
*)
	echo "Only an .app or a .dmg is notarised here."
	exit 2
	;;
esac

echo "Submitting $(basename "$TARGET") for notarisation (this usually takes a few minutes)..."
# notarytool's own exit status does not say whether Apple accepted it; its answer does.
if ! xcrun notarytool submit "$UPLOAD" "${KEY[@]}" --wait --timeout 45m --output-format json >"$WORK/answer.json"; then
	echo "The notary service did not answer as expected:"
	cat "$WORK/answer.json"
fi
STATUS="$(plutil -extract status raw -o - "$WORK/answer.json" 2>/dev/null || echo unknown)"
SUBMISSION="$(plutil -extract id raw -o - "$WORK/answer.json" 2>/dev/null || echo "")"
if [ "$STATUS" != "Accepted" ]; then
	echo "Notarisation ended as '$STATUS'${SUBMISSION:+ (submission $SUBMISSION)}."
	if [ -n "$SUBMISSION" ]; then
		echo "Apple's log:"
		xcrun notarytool log "$SUBMISSION" "${KEY[@]}" || true
	fi
	exit 1
fi
echo "Accepted (submission $SUBMISSION)."

xcrun stapler staple "$TARGET"
xcrun stapler validate "$TARGET"
case "$TARGET" in
*.app) spctl --assess --type execute --verbose=4 "$TARGET" ;;
*.dmg) spctl --assess --type open --context context:primary-signature --verbose=4 "$TARGET" ;;
esac
echo "Notarised and stapled $TARGET."
