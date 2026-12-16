#!/usr/bin/env bash
# Builds Kite.app (Apple silicon, macOS 14+) into dist/ and signs it ad hoc with the hardened runtime (scripts/sign.sh).
#
#   scripts/bundle.sh             release build, dist/Kite.app
#   scripts/bundle.sh --no-build  bundle the binary that is already in the target directory
#
# KITE_CHANNEL=beta marks the build as a Beta (KiteUpdateChannel in its Info.plist), so it follows Beta updates
# until the person picks a channel; any other value, or none, is Stable. Sparkle (the release in sparkle-version.sh) is
# downloaded once into the target directory, checked against its SHA-256 and put in Contents/Frameworks.
#
# The Metal shaders are compiled at build time (GPUI's build script runs `xcrun metal`), so a bundle never pays for
# compiling them at launch. Xcode 26 ships the Metal toolchain as a separate component; this script refuses to go on
# without it rather than produce a slower app (install it with `xcodebuild -downloadComponent MetalToolchain`).
# Respects CARGO_TARGET_DIR. A download build signs it again with the Developer ID, notarises it and puts it in a
# disk image (scripts/sign.sh, notarize.sh and dmg.sh; docs/macos-release.md).
set -euo pipefail
cd "$(dirname "$0")/.."

BUILD=1
while [ $# -gt 0 ]; do
	case "$1" in
	--no-build) BUILD=0; shift ;;
	*) echo "usage: scripts/bundle.sh [--no-build]"; exit 2 ;;
	esac
done

if [ "$(uname -s)" != Darwin ] || [ "$(uname -m)" != arm64 ]; then
	echo "Kite.app is built on an Apple silicon Mac (this is $(uname -s) $(uname -m))."
	exit 1
fi
if ! xcrun -sdk macosx metal -v >/dev/null 2>&1; then
	echo "The Metal toolchain is missing, so the shaders cannot be precompiled."
	echo "Install it with: xcodebuild -downloadComponent MetalToolchain"
	exit 1
fi

TARGET_DIR="${CARGO_TARGET_DIR:-target}"
if [ "$BUILD" = 1 ]; then
	cargo build --release --locked -p kite-app
fi
BINARY="$TARGET_DIR/release/kite"
if [ ! -x "$BINARY" ]; then
	echo "No release binary at $BINARY; run without --no-build."
	exit 1
fi
# A build with the runtime-shaders feature compiles the shaders at every launch; never bundle it. Such a build
# carries this marker (app/src/main.rs).
if grep -qa "kite:runtime-shaders-build" "$BINARY"; then
	echo "$BINARY was built with runtime shaders (--features runtime-shaders); rebuild without --no-build."
	exit 1
fi

# Sparkle, the updater (docs/macos-release.md), pinned in sparkle-version.sh.
# shellcheck source=scripts/sparkle-version.sh
. scripts/sparkle-version.sh
if [ ! -d "$SPARKLE_DIR/Sparkle.framework" ]; then
	DOWNLOAD="$(mktemp -d)"
	ARCHIVE="$DOWNLOAD/Sparkle-$SPARKLE_VERSION.tar.xz"
	curl --fail --silent --show-error --location --retry 3 --output "$ARCHIVE" \
		"https://github.com/sparkle-project/Sparkle/releases/download/$SPARKLE_VERSION/Sparkle-$SPARKLE_VERSION.tar.xz"
	if [ "$(shasum -a 256 "$ARCHIVE" | cut -d' ' -f1)" != "$SPARKLE_SHA256" ]; then
		rm -rf "$DOWNLOAD"
		echo "Sparkle $SPARKLE_VERSION's download does not match its SHA-256; nothing was bundled."
		exit 1
	fi
	# Unpacked beside the cache and renamed into place only once complete, so an interrupted run never leaves a cache
	# that the check above would take for whole.
	STAGING="$SPARKLE_DIR.partial"
	rm -rf "$STAGING" "$SPARKLE_DIR"
	mkdir -p "$STAGING"
	tar -xJf "$ARCHIVE" -C "$STAGING"
	mv "$STAGING" "$SPARKLE_DIR"
	rm -rf "$DOWNLOAD"
fi

case "${KITE_CHANNEL:-stable}" in
beta) CHANNEL=beta ;;
*) CHANNEL=stable ;;
esac

VERSION="$(sed -n '/^\[workspace.package\]/,/^\[/s/^version = "\(.*\)"/\1/p' Cargo.toml)"
# CFBundleVersion: the commit count, which only grows on main. A shallow clone cannot count (it would always say 1),
# so it needs KITE_BUILD_NUMBER or the history (CI fetches it without the file contents, filter blob:none).
if [ -n "${KITE_BUILD_NUMBER:-}" ]; then
	BUILD_NUMBER="$KITE_BUILD_NUMBER"
elif [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = "true" ]; then
	echo "This is a shallow clone, so the build number (the commit count) is unknown. Fetch the history"
	echo "(git fetch --unshallow --filter=blob:none) or set KITE_BUILD_NUMBER."
	exit 1
else
	BUILD_NUMBER="$(git rev-list --count HEAD 2>/dev/null || echo 1)"
fi

APP=dist/Kite.app
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BINARY" "$APP/Contents/MacOS/Kite"
sed -e "s/@VERSION@/$VERSION/" -e "s/@BUILD@/$BUILD_NUMBER/" -e "s/@CHANNEL@/$CHANNEL/" resources/Info.plist \
	>"$APP/Contents/Info.plist"
printf 'APPL????' >"$APP/Contents/PkgInfo"
plutil -lint "$APP/Contents/Info.plist" >/dev/null
# The framework without its XPC services, which only a sandboxed app needs (Kite is not sandboxed), nor its headers.
mkdir -p "$APP/Contents/Frameworks"
ditto "$SPARKLE_DIR/Sparkle.framework" "$APP/Contents/Frameworks/Sparkle.framework"
FRAMEWORK="$APP/Contents/Frameworks/Sparkle.framework"
rm -rf "$FRAMEWORK/XPCServices" "$FRAMEWORK/Versions/B/XPCServices" "$FRAMEWORK/Headers" "$FRAMEWORK/PrivateHeaders" \
	"$FRAMEWORK/Modules" "$FRAMEWORK/Versions/B/Headers" "$FRAMEWORK/Versions/B/PrivateHeaders" \
	"$FRAMEWORK/Versions/B/Modules"
cp "$SPARKLE_DIR/LICENSE" "$APP/Contents/Resources/Sparkle-LICENSE.txt"

KITE_APP="$APP" scripts/sign.sh -
echo "Built $APP ($VERSION, build $BUILD_NUMBER, $CHANNEL, $(du -sh "$APP" | cut -f1))"
