// scripts/on-main.sh against a throwaway repository and its clone, including the refs that would fool a short name:
// a tag and a branch named `origin/main` on a commit main does not contain. macos.yml runs it:
//
//   node --test apps/macos/scripts/on-main.test.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";

const SCRIPT = fileURLToPath(new URL("./on-main.sh", import.meta.url));

// No configuration of the machine running the test reaches these repositories.
const ENV = {
	...process.env,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "Test",
	GIT_AUTHOR_EMAIL: "test@example.com",
	GIT_COMMITTER_NAME: "Test",
	GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd, ...args) {
	const result = spawnSync("git", args, { cwd, env: ENV, encoding: "utf8" });
	assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
	return result.stdout.trim();
}

function onMain(cwd, commit) {
	return spawnSync("bash", [SCRIPT, commit], { cwd, env: ENV, encoding: "utf8" }).status;
}

let root;
let clone;
let merged;
let tip;
let unmerged;

before(() => {
	root = mkdtempSync(join(tmpdir(), "kite-on-main-"));
	const origin = join(root, "origin");
	git(root, "init", "--quiet", "--initial-branch=main", origin);
	const commit = (name) => {
		writeFileSync(join(origin, name), name);
		git(origin, "add", name);
		git(origin, "commit", "--quiet", "-m", name);
		return git(origin, "rev-parse", "HEAD");
	};
	merged = commit("one");
	tip = commit("two");
	git(origin, "switch", "--quiet", "-c", "side", merged);
	unmerged = commit("three");
	git(origin, "switch", "--quiet", "main");

	clone = join(root, "clone");
	git(root, "clone", "--quiet", "--no-checkout", origin, clone);
	// What a pushed tag or branch named origin/main, or a stale remote-tracking branch, would leave in a checkout.
	git(clone, "tag", "origin/main", unmerged);
	git(clone, "branch", "origin/main", unmerged);
	git(clone, "update-ref", "refs/remotes/origin/main", unmerged);
});

after(() => rmSync(root, { recursive: true, force: true }));

test("the short name origin/main is the trap: it names the unmerged commit here", () => {
	assert.equal(git(clone, "rev-parse", "--quiet", "origin/main"), unmerged);
});

test("main's tip and its ancestors are on main", () => {
	assert.equal(onMain(clone, tip), 0);
	assert.equal(onMain(clone, merged), 0);
});

test("a commit main does not contain is refused, whatever is named origin/main", () => {
	assert.equal(onMain(clone, unmerged), 1);
});

test("anything but a full commit id is refused", () => {
	assert.equal(onMain(clone, "origin/main"), 2);
	assert.equal(onMain(clone, unmerged.slice(0, 12)), 2);
	assert.equal(onMain(clone, ""), 2);
	assert.equal(onMain(clone, "0".repeat(40)), 2);
});
