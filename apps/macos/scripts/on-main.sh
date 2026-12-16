#!/usr/bin/env bash
# Is a commit on main? The release workflow asks before anything is signed (docs/macos-release.md).
#
# Usage: scripts/on-main.sh <commit id>
#
# Exits 0 when the commit is main's tip or one of its ancestors, 1 when it is not, and 2 when it cannot tell.
#
# main is fetched into refs/remotes/origin/main here, without tags, whatever the checkout left there, and only full
# ref names and commit ids are compared. A short name such as `origin/main` would be looked up by git's rules, where a
# tag or a branch named `origin/main` comes before the remote-tracking branch: such a tag on any commit would pass.
#
# This guards against mistakes, not against a malicious commit, which could change this script or the workflow that
# calls it: the tag ruleset and the environment's required reviewers are what keep a release in the right hands.
set -euo pipefail

commit="${1:-}"
if ! [[ "$commit" =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]]; then
	echo "on-main.sh: give the full commit id, not \"$commit\"" >&2
	exit 2
fi

main_ref=refs/remotes/origin/main
if ! git fetch --quiet --no-tags origin "+refs/heads/main:$main_ref"; then
	echo "on-main.sh: could not fetch main" >&2
	exit 2
fi
if ! main="$(git rev-parse --verify --quiet "$main_ref^{commit}")"; then
	echo "on-main.sh: $main_ref is not a commit" >&2
	exit 2
fi
if ! git cat-file -e "$commit^{commit}" 2>/dev/null; then
	echo "on-main.sh: $commit is not a commit of this repository" >&2
	exit 2
fi

status=0
git merge-base --is-ancestor "$commit" "$main" || status=$?
case "$status" in
0) echo "$commit is on main ($main)." ;;
1) echo "$commit is not on main ($main)." >&2 ;;
*)
	echo "on-main.sh: git merge-base failed" >&2
	exit 2
	;;
esac
exit "$status"
