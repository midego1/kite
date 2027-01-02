import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { commitSubjects } from "../release-notes.mjs";
import {
	planManualRelease,
	planRelease,
	publishRelease,
	releaseTag,
	renderPublishedNotes,
} from "./release-publish-utils.mjs";

const USAGE = "Usage: release-publish.mjs (--event <path> | --sha <sha>) [--dry-run]";

const defaultGit = (...gitArgs) =>
	execFileSync("git", gitArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();

function isAncestor(git, sha, of) {
	try {
		git("merge-base", "--is-ancestor", sha, of);
		return true;
	} catch {
		return false;
	}
}

/** The previous release tag reachable from `sha`, or the first commit when there is none. */
function previousRelease(git, sha) {
	try {
		return git("describe", "--tags", "--abbrev=0", "--match", "v*", `${sha}^`);
	} catch {
		return git("rev-list", "--max-parents=0", sha).split("\n").pop();
	}
}

export function parseArgs(args) {
	const dryRun = args.includes("--dry-run");
	const eventIndex = args.indexOf("--event");
	const shaIndex = args.indexOf("--sha");
	const eventPath = eventIndex === -1 ? undefined : args[eventIndex + 1];
	const sha = shaIndex === -1 ? undefined : args[shaIndex + 1];
	if ((eventIndex === -1) === (shaIndex === -1)) return { error: USAGE };
	if (eventIndex !== -1 && !eventPath) return { error: USAGE };
	if (shaIndex !== -1 && !sha) return { error: USAGE };
	if (sha !== undefined && !/^[0-9a-f]{40}$/.test(sha)) {
		return { error: `Commit ${sha} is not a full 40-character commit SHA` };
	}
	return { dryRun, eventPath, sha };
}

export async function runReleasePublish({
	args = process.argv.slice(2),
	env = process.env,
	fetch: doFetch = fetch,
	git = defaultGit,
	readFile = readFileSync,
	subjects = commitSubjects,
	log = console.log,
	error = console.error,
} = {}) {
	const parsed = parseArgs(args);
	if (parsed.error) {
		error(parsed.error);
		return 2;
	}
	const { dryRun, eventPath, sha: inputSha } = parsed;
	const manual = inputSha !== undefined;
	const token = env.GITHUB_TOKEN;
	const repo = env.GITHUB_REPOSITORY;
	if (manual && (!token || !repo)) {
		error("GITHUB_TOKEN and GITHUB_REPOSITORY are required");
		return 2;
	}

	let plan;
	if (manual) {
		try {
			plan = await planManualRelease(inputSha, { fetch: doFetch, token, repo });
		} catch (err) {
			error(err instanceof Error ? err.message : "could not find the production deploy");
			return 1;
		}
		if (plan.sha !== inputSha) {
			error(`Refusing to publish ${plan.sha} instead of ${inputSha}`);
			return 1;
		}
	} else {
		plan = planRelease(JSON.parse(readFile(eventPath, "utf8")));
		if (plan.skip) {
			log(JSON.stringify(plan, null, 2));
			return 0;
		}
	}

	// The workflow checks out the default branch and runs this script from it, so a deploy is only
	// released when its commit is on that branch.
	if (!isAncestor(git, plan.sha, "HEAD")) {
		if (manual) {
			error(`Commit ${plan.sha} is not on the default branch; no release was made.`);
			return 1;
		}
		log(`::warning::Deployed commit ${plan.sha} is not on the default branch; no release was made.`);
		return 0;
	}

	const version = git("show", `${plan.sha}:VERSION`).trim();
	const tag = releaseTag(version);
	const base = previousRelease(git, plan.sha);
	const notes = renderPublishedNotes({
		version,
		changelog: git("show", `${plan.sha}:CHANGELOG.md`),
		base,
		subjects: subjects(base, plan.sha),
	});

	if (dryRun) {
		log(JSON.stringify({ ...plan, version, tag, base }, null, 2));
		log(notes);
		return 0;
	}

	if (!token || !repo) {
		error("GITHUB_TOKEN and GITHUB_REPOSITORY are required");
		return 2;
	}

	try {
		const result = await publishRelease({ sha: plan.sha, version, notes }, { fetch: doFetch, token, repo });
		if (result.outcome === "not-bumped") {
			if (manual) {
				error(
					`VERSION is still ${version}, already released as ${tag} at ${result.taggedSha}; refusing to publish ${plan.sha}.`,
				);
				return 1;
			}
			// Feature merges deploy without a release; the next release pull request bumps VERSION.
			log(`VERSION is still ${version}, released as ${tag} at ${result.taggedSha}; nothing to publish.`);
		} else if (result.outcome === "already-published") {
			log(`${tag} is already published (${result.url}); leaving its notes untouched.`);
		} else {
			const how = result.outcome === "published-draft" ? "Published the draft" : "Published";
			log(`${how} ${tag}${result.createdTag ? " and created its tag" : ""}: ${result.url}`);
		}
		return 0;
	} catch (err) {
		error(err instanceof Error ? err.message : "publishing failed");
		return 1;
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	process.exitCode = await runReleasePublish();
}
