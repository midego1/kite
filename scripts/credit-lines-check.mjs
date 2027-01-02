import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { CHECKED_AUTHOR, commitProblems, quoted, textProblems } from "./credit-lines-utils.mjs";

// The "Credit lines" pull request check (.github/workflows/credit-lines.yml). Node built-ins only.
//
//   node scripts/credit-lines-check.mjs <base> <head> [also-not...]
//
// Checks the commits reachable from <head> but from neither <base> nor the other revisions, so a credit already on
// main never fails a later pull request. In a workflow it also reads the pull request's author, title and text from
// the event file: they come from strangers, so they never pass through a shell. Without that file it checks the
// commits only.

const FIELDS = ["sha", "authorName", "authorEmail", "committerName", "committerEmail", "message"];

/** A shallow checkout holds only part of the history, so commits could pass unseen. */
function isShallow() {
	return execFileSync("git", ["rev-parse", "--is-shallow-repository"], { encoding: "utf8" }).trim() === "true";
}

function readCommits(base, head, alsoNot) {
	const format = "--format=%H%x00%an%x00%ae%x00%cn%x00%ce%x00%B";
	const output = execFileSync(
		"git",
		["log", "--no-show-signature", "-z", format, head, "--not", base, ...alsoNot, "--"],
		{ encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
	);
	const values = output.split("\0");
	return Array.from({ length: Math.floor(values.length / FIELDS.length) }, (_, commit) =>
		Object.fromEntries(FIELDS.map((field, index) => [field, values[commit * FIELDS.length + index]])),
	);
}

function main() {
	const revisions = process.argv.slice(2);
	if (revisions.length < 2 || !revisions.every((revision) => /^[A-Za-z0-9][A-Za-z0-9._/^~-]*$/.test(revision))) {
		console.error("Usage: credit-lines-check.mjs <base> <head> [also-not...]");
		return 2;
	}
	let pullRequest = null;
	if (process.env.GITHUB_EVENT_PATH) {
		pullRequest = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")).pull_request;
		if (!pullRequest?.user?.login) {
			console.error("The event in GITHUB_EVENT_PATH names no pull request.");
			return 2;
		}
		if (pullRequest.user.login !== CHECKED_AUTHOR) {
			console.log(
				`Passed: this pull request was opened by ${quoted(pullRequest.user.login)}, and credit lines are only checked in ${CHECKED_AUTHOR}'s own.`,
			);
			return 0;
		}
	}
	if (isShallow()) {
		console.error(
			"This checkout is shallow, so commits between the base and the head can be missing. Fetch the whole history first (`fetch-depth: 0` in a workflow, `git fetch --unshallow` by hand).",
		);
		return 2;
	}
	const [base, head, ...alsoNot] = revisions;
	const commits = readCommits(base, head, alsoNot);
	const inCommits = commitProblems(commits);
	const inText = pullRequest ? textProblems(pullRequest) : [];
	const checked = `${commits.length} commit(s)${pullRequest ? ", the title and the text" : ""}`;
	if (!inCommits.length && !inText.length) {
		console.log(`Passed: no credit lines for AI tools in ${checked}.`);
		return 0;
	}
	console.error(`Credit lines for AI tools found (checked ${checked}):\n`);
	console.error([...inCommits, ...inText].map((problem) => `- ${problem}`).join("\n"));
	if (inCommits.length)
		console.error(
			"\nTo put the commits right: first set git's user.name and user.email to your own, then write the commits again without those lines. For the last commit that is `git commit --amend --reset-author`; for older ones, mark them `edit` in `git rebase -i` and do the same. Push with `--force-with-lease`, or put the change on a new branch as new commits and open a new pull request.",
		);
	if (inText.length)
		console.error(
			"\nTo put the title or text right: edit it on GitHub and remove those lines. The check runs again by itself.",
		);
	return 1;
}

try {
	process.exitCode = main();
} catch (error) {
	console.error(`The check could not run: ${error.message}`);
	process.exitCode = 2;
}
