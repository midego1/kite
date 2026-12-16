# shellcheck shell=bash
# The Sparkle release bundle.sh puts in the app and publish-update.sh signs with, pinned with its digest: a new
# version is a change here, reviewed. Sourced, not run. SPARKLE_DIR is where bundle.sh unpacks it.
# shellcheck disable=SC2034
SPARKLE_VERSION=2.11.0
# shellcheck disable=SC2034
SPARKLE_SHA256=34940e60a4f8a0b1c3bcbb8a6ecc15a0708b55d0b667e9a3bfc732df354bb89e
# shellcheck disable=SC2034
SPARKLE_DIR="${CARGO_TARGET_DIR:-target}/sparkle/$SPARKLE_VERSION"
