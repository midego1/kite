#!/usr/bin/env bash
# Publishes dist/Kite.app as a Sparkle update (docs/macos-release.md): zips the notarised app, signs the archive with
# the EdDSA key, adds it to the appcast of its channel (KiteUpdateChannel in the app's Info.plist), signs the feed and
# uploads both to the R2 bucket behind SUFeedURL.
#
#   SPARKLE_ED_PRIVATE_KEY=… R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=… R2_BUCKET=… R2_ENDPOINT=… \
#     scripts/publish-update.sh
#
# R2_ENDPOINT is the bucket's S3 endpoint, https://<account id>.r2.cloudflarestorage.com. What's new is the
# version's section of CHANGELOG.md (a Beta's: "Unreleased"), put inside the signed feed (scripts/release-notes.mjs).
# KITE_APP names another bundle than dist/Kite.app. The archive and the feed are read from the paths of SUFeedURL: a
# feed at https://host/macos/appcast.xml is the object macos/appcast.xml and its archives
# macos/Kite-<version>-<build>-<digest>.zip (-<build>-beta-<digest>.zip for a Beta), where the digest is the start of
# the archive's SHA-256: an archive is never replaced, so a feed always names bytes its signature fits. Nothing is
# uploaded unless the app is notarised, the private key belongs to the app's SUPublicEDKey and the archive's signature
# verifies with it. No secret is passed on a command line. The archives of updates the feed drops (it keeps the newest
# ten of each channel, and one build's newer archive replaces its older one) are deleted afterwards.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077

APP="${KITE_APP:-dist/Kite.app}"
for name in SPARKLE_ED_PRIVATE_KEY R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET R2_ENDPOINT; do
	if [ -z "${!name:-}" ]; then
		echo "$name is not set; nothing was published."
		exit 1
	fi
done
if [ ! -d "$APP" ]; then
	echo "No app at $APP; nothing was published."
	exit 1
fi
# shellcheck source=scripts/sparkle-version.sh
. scripts/sparkle-version.sh
SIGN_UPDATE="$SPARKLE_DIR/bin/sign_update"
if [ ! -x "$SIGN_UPDATE" ]; then
	echo "No sign_update at $SIGN_UPDATE; run scripts/bundle.sh first."
	exit 1
fi

plist() {
	plutil -extract "$1" raw -o - "$APP/Contents/Info.plist" 2>/dev/null || true
}
VERSION="$(plist CFBundleShortVersionString)"
BUILD="$(plist CFBundleVersion)"
CHANNEL="$(plist KiteUpdateChannel)"
FEED_URL="$(plist SUFeedURL)"
BUNDLE_ID="$(plist CFBundleIdentifier)"
PUBLIC_KEY="$(plist SUPublicEDKey)"
if [ -z "$PUBLIC_KEY" ]; then
	echo "The app has no SUPublicEDKey in its Info.plist, so no update could be checked; nothing was published."
	exit 1
fi
case "$FEED_URL" in
https://*/*.xml) ;;
*)
	echo "SUFeedURL ($FEED_URL) is not an https address of an .xml file; nothing was published."
	exit 1
	;;
esac
case "$R2_ENDPOINT" in
https://*) ;;
*)
	echo "R2_ENDPOINT is not an https address; nothing was published."
	exit 1
	;;
esac
BASE_URL="${FEED_URL%/*}"
FEED_KEY="${FEED_URL#https://*/}"
PREFIX="${FEED_KEY%/*}"
if [ "$PREFIX" = "$FEED_KEY" ]; then
	PREFIX=""
else
	PREFIX="$PREFIX/"
fi
# A Beta's archive has a name of its own: a Beta and the Stable release of the same commit share the build number.
if [ "$CHANNEL" = beta ]; then
	ARCHIVE_BASE="Kite-$VERSION-$BUILD-beta"
else
	ARCHIVE_BASE="Kite-$VERSION-$BUILD"
fi
OBJECTS="${R2_ENDPOINT%/}/$R2_BUCKET"

if ! xcrun stapler validate "$APP" >/dev/null; then
	echo "$APP carries no notarisation ticket; run scripts/notarize.sh first. Nothing was published."
	exit 1
fi
if [ "$(printf '%s' "$SPARKLE_ED_PRIVATE_KEY" | node scripts/appcast.mjs public-key)" != "$PUBLIC_KEY" ]; then
	echo "SPARKLE_ED_PRIVATE_KEY is not the key of the app's SUPublicEDKey; nothing was published."
	exit 1
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# The access key goes to curl in a file only this user can read, never on its command line.
case "$R2_ACCESS_KEY_ID$R2_SECRET_ACCESS_KEY" in
*[!A-Za-z0-9]*)
	echo "R2_ACCESS_KEY_ID or R2_SECRET_ACCESS_KEY holds characters an R2 key never does; nothing was published."
	exit 1
	;;
esac
printf 'user = "%s:%s"\n' "$R2_ACCESS_KEY_ID" "$R2_SECRET_ACCESS_KEY" >"$WORK/curl.conf"
r2() {
	curl --config "$WORK/curl.conf" --aws-sigv4 "aws:amz:auto:s3" --silent --show-error --retry 3 "$@"
}

# PUT <file> <key> <content type> <cache control> [curl options]; prints the HTTP status.
put() {
	local file="$1" key="$2" type="$3" cache="$4"
	shift 4
	r2 --upload-file "$file" --output "$WORK/put.out" --write-out '%{http_code}' \
		--header "x-amz-content-sha256: $(shasum -a 256 "$file" | cut -d' ' -f1)" \
		--header "Content-Type: $type" --header "Cache-Control: $cache" "$@" "$OBJECTS/$key"
}

ditto -c -k --sequesterRsrc --keepParent "$APP" "$WORK/Kite.zip"
ARCHIVE_NAME="$ARCHIVE_BASE-$(shasum -a 256 "$WORK/Kite.zip" | cut -c1-16).zip"
mv "$WORK/Kite.zip" "$WORK/$ARCHIVE_NAME"
SIGNED="$(printf '%s' "$SPARKLE_ED_PRIVATE_KEY" | "$SIGN_UPDATE" --ed-key-file - "$WORK/$ARCHIVE_NAME")"
node scripts/appcast.mjs verify --file "$WORK/$ARCHIVE_NAME" --signed "$SIGNED" --public-key "$PUBLIC_KEY"

# The feed as it is now, and its ETag, so the new one replaces exactly that one (two releases at once cannot drop
# each other's update).
STATUS="$(r2 --output "$WORK/current.xml" --dump-header "$WORK/current.headers" --write-out '%{http_code}' \
	"$OBJECTS/$FEED_KEY")"
case "$STATUS" in
200)
	ETAG="$(sed -n 's/^[Ee][Tt][Aa][Gg]:[[:space:]]*//p' "$WORK/current.headers" | tr -d '\r' | tail -1)"
	if [ -z "$ETAG" ]; then
		echo "The feed came back without an ETag; nothing was published."
		exit 1
	fi
	CONDITION="If-Match: $ETAG"
	;;
404)
	rm -f "$WORK/current.xml"
	CONDITION="If-None-Match: *"
	echo "No feed at $FEED_KEY yet; this update starts it."
	;;
*)
	echo "Reading the feed answered HTTP $STATUS; nothing was published."
	cat "$WORK/current.xml" 2>/dev/null || true
	exit 1
	;;
esac

# What's new: a Stable update must have its version's section; a Beta has "Unreleased", or nothing when that is empty.
NOTES=()
if [ "$CHANNEL" = beta ]; then
	if node scripts/release-notes.mjs Unreleased >"$WORK/notes.md" 2>/dev/null; then
		NOTES=(--notes-file "$WORK/notes.md")
	fi
else
	node scripts/release-notes.mjs "$VERSION" >"$WORK/notes.md"
	NOTES=(--notes-file "$WORK/notes.md")
fi
node scripts/appcast.mjs --feed "$WORK/current.xml" --out "$WORK/appcast.xml" --version "$VERSION" --build "$BUILD" \
	--channel "$CHANNEL" --url "$BASE_URL/$ARCHIVE_NAME" --signed "$SIGNED" --dropped "$WORK/dropped.txt" \
	--bundle-id "$BUNDLE_ID" ${NOTES[@]+"${NOTES[@]}"}
printf '%s' "$SPARKLE_ED_PRIVATE_KEY" | "$SIGN_UPDATE" --ed-key-file - "$WORK/appcast.xml" >/dev/null
if ! grep -q "sparkle-signatures" "$WORK/appcast.xml"; then
	echo "sign_update left the feed unsigned; nothing was published."
	exit 1
fi

# The archive first, so the feed never names one that is not there. Its name holds its digest, so it is a new object
# even for a build published again: until the feed is replaced, the feed and the archive it names still fit, and
# nothing that serves the archive can hold older bytes under its name. The archive the feed named before stays. It is
# written only where no object has its name yet (If-None-Match), so no object is ever replaced: one already there
# (412) has the same digest, from an earlier run of this build that stopped before the feed was written.
STATUS="$(put "$WORK/$ARCHIVE_NAME" "$PREFIX$ARCHIVE_NAME" application/zip "public, max-age=31536000, immutable" \
	--header "If-None-Match: *")"
case "$STATUS" in
200) ;;
412) echo "$ARCHIVE_NAME is in the bucket already (its name is its digest, so these are its bytes); it is kept." ;;
*)
	echo "Uploading $ARCHIVE_NAME answered HTTP $STATUS; the feed is unchanged."
	cat "$WORK/put.out"
	exit 1
	;;
esac
STATUS="$(put "$WORK/appcast.xml" "$FEED_KEY" "application/xml; charset=utf-8" no-cache --header "$CONDITION")"
case "$STATUS" in
200) ;;
412)
	echo "The feed changed while this update was being added (another release?); run this again. The feed is unchanged."
	exit 1
	;;
*)
	echo "Uploading the feed answered HTTP $STATUS; the feed is unchanged."
	cat "$WORK/put.out"
	exit 1
	;;
esac

# The archives of updates the feed no longer lists: no app is offered them any more. Only names this script makes
# are deleted, and a failure (an HTTP error, or no answer at all) only leaves an archive behind: the feed is out.
while IFS= read -r url; do
	name="${url#"$BASE_URL"/}"
	case "$name" in
	Kite-[0-9]*.zip) ;;
	*) continue ;;
	esac
	case "$name" in
	*/*) continue ;;
	esac
	if ! STATUS="$(r2 --request DELETE --output "$WORK/delete.out" --write-out '%{http_code}' \
		"$OBJECTS/$PREFIX$name")"; then
		echo "Could not delete $name (R2 did not answer); it stays in the bucket."
		continue
	fi
	if [ "$STATUS" = 204 ] || [ "$STATUS" = 200 ] || [ "$STATUS" = 404 ]; then
		echo "Deleted $name, which the feed no longer lists."
	else
		echo "Could not delete $name (HTTP $STATUS); it stays in the bucket."
	fi
done <"$WORK/dropped.txt"

echo "Published Kite $VERSION (build $BUILD) on $CHANNEL: $BASE_URL/$ARCHIVE_NAME"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
	echo "Published Kite $VERSION (build $BUILD) as a $CHANNEL update: $BASE_URL/$ARCHIVE_NAME" >>"$GITHUB_STEP_SUMMARY"
fi
