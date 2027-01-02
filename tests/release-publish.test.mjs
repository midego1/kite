import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runReleasePublish } from "../scripts/deploy/release-publish.mjs";
import {
	planManualRelease,
	planRelease,
	publishRelease,
	releaseTag,
	renderPublishedNotes,
} from "../scripts/deploy/release-publish-utils.mjs";

const fixture = (name) =>
	JSON.parse(readFileSync(new URL(`./fixtures/deploy-record/${name}.json`, import.meta.url), "utf8"));

function withCheck(name, patch) {
	const event = fixture(name);
	Object.assign(event.check_run, patch);
	return event;
}

const SHA = fixture("check-run-success").check_run.head_sha;
const OTHER_SHA = "fedcba9876543210fedcba9876543210fedcba98";

test("a successful production deploy of kite is released at its commit", () => {
	assert.deepEqual(planRelease(fixture("check-run-success")), {
		sha: SHA,
		buildId: fixture("check-run-success").check_run.external_id,
	});
});

test("previews, failures, other Workers and other apps are not released", () => {
	for (const name of ["check-run-preview", "check-run-failure", "check-run-other-app", "check-run-relay-production"]) {
		const plan = planRelease(fixture(name));
		assert.equal(plan.skip, true, name);
		assert.ok(plan.reason, name);
	}
	assert.match(planRelease(fixture("check-run-preview")).reason, /preview\/kite is not the production deploy/);
	assert.match(planRelease(fixture("check-run-relay-production")).reason, /not the production deploy/);
	assert.match(planRelease(withCheck("check-run-success", { conclusion: "cancelled" })).reason, /state is error/);
	assert.equal(planRelease(withCheck("check-run-success", { conclusion: "neutral" })).skip, true);
	assert.match(planRelease(withCheck("check-run-success", { head_sha: "main" })).reason, /not a commit SHA/);
});

test("the tag is v plus a calendar VERSION", () => {
	assert.equal(releaseTag("2026.10.22.1\n"), "v2026.10.22.1");
	assert.throws(() => releaseTag("0.5.0.1"), /not a calendar version/);
	assert.throws(() => releaseTag(""), /\(empty\) is not a calendar version/);
});

const CHANGELOG =
	"# Changelog\n\n## [Unreleased]\n\n## [2026.10.22.1] - 2026-10-22\n\n### Changed\n\n- Releases publish themselves.\n\n## [2026.10.22.0] - 2026-10-22\n\n- Old.\n";

test("published notes are the changelog section, then the commits since the previous release", () => {
	const notes = renderPublishedNotes({
		version: "2026.10.22.1",
		changelog: CHANGELOG,
		base: "v2026.10.22.0",
		subjects: ["feat(release): publish", "fix(release): tag", "chore(release): 2026.10.22.1"],
	});
	assert.equal(
		notes,
		"### Changed\n\n- Releases publish themselves.\n\n## Commits\n\nCompared with v2026.10.22.0.\n\n### Features\n\n- feat(release): publish\n\n### Fixes\n\n- fix(release): tag\n\n### Maintenance\n\n- chore(release): 2026.10.22.1\n\n",
	);
	assert.doesNotMatch(notes, /Review before publishing/);
});

test("a version without a changelog section still gets notes", () => {
	const notes = renderPublishedNotes({ version: "2026.10.23.0", changelog: CHANGELOG, base: "abc", subjects: [] });
	assert.match(notes, /^CHANGELOG\.md has no notes for 2026\.10\.23\.0\./);
	assert.match(notes, /No new commits in this comparison\./);
});

/** A tiny in-memory GitHub: tag refs, annotated tag objects, releases and check runs. */
function fakeGitHub({ refs = {}, tagObjects = {}, releases = [], checkRuns = [] } = {}) {
	const calls = [];
	const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
	const fn = async (url, init = {}) => {
		const method = init.method ?? "GET";
		const { pathname, searchParams } = new URL(String(url));
		const path = pathname.replace(/^\/repos\/example\/kite/, "");
		const body = init.body ? JSON.parse(init.body) : undefined;
		calls.push({ method, path, body, headers: init.headers, page: searchParams.get("page") });
		const checkRunsMatch = /^\/commits\/[0-9a-f]{40}\/check-runs$/.exec(path);
		if (method === "GET" && checkRunsMatch) {
			const page = Number(searchParams.get("page"));
			return json({
				total_count: checkRuns.length,
				check_runs: checkRuns.slice((page - 1) * 100, page * 100),
			});
		}
		const refMatch = /^\/git\/ref\/tags\/(.+)$/.exec(path);
		if (method === "GET" && refMatch) {
			const ref = refs[refMatch[1]];
			return ref ? json({ ref: `refs/tags/${refMatch[1]}`, object: ref }) : json({ message: "Not Found" }, 404);
		}
		const tagMatch = /^\/git\/tags\/(.+)$/.exec(path);
		if (method === "GET" && tagMatch) return json({ object: tagObjects[tagMatch[1]] });
		if (method === "POST" && path === "/git/refs") return json({ ref: body.ref, object: { sha: body.sha } }, 201);
		if (method === "GET" && path === "/releases") {
			const page = Number(searchParams.get("page"));
			return json(releases.slice((page - 1) * 100, page * 100));
		}
		if (method === "POST" && path === "/releases") return json({ id: 501, html_url: "https://example/r/501" }, 201);
		if (method === "PATCH" && path.startsWith("/releases/"))
			return json({ id: Number(path.split("/")[2]), html_url: "https://example/r/draft" });
		return json({ message: "unexpected" }, 500);
	};
	return { fn, calls };
}

const release = (overrides = {}) => ({ sha: SHA, version: "2026.10.22.1\n", notes: "Notes.\n", ...overrides });
const options = (fn) => ({ fetch: fn, token: "tok", repo: "example/kite" });

test("a new version: creates a lightweight tag on the commit, then a published latest release", async () => {
	const { fn, calls } = fakeGitHub();
	const result = await publishRelease(release(), options(fn));
	assert.deepEqual(result, {
		outcome: "published",
		tag: "v2026.10.22.1",
		createdTag: true,
		url: "https://example/r/501",
	});
	assert.deepEqual(
		calls.map((call) => `${call.method} ${call.path}`),
		["GET /git/ref/tags/v2026.10.22.1", "POST /git/refs", "GET /releases", "POST /releases"],
	);
	assert.deepEqual(calls[1].body, { ref: "refs/tags/v2026.10.22.1", sha: SHA });
	assert.deepEqual(calls[3].body, {
		tag_name: "v2026.10.22.1",
		target_commitish: SHA,
		name: "Kite 2026.10.22.1",
		body: "Notes.\n",
		draft: false,
		make_latest: "true",
	});
	assert.equal(calls[0].headers.Authorization, "Bearer tok");
});

test("a draft for the tag is published with the new notes instead of creating a second release", async () => {
	const { fn, calls } = fakeGitHub({
		refs: { "v2026.10.22.1": { type: "commit", sha: SHA } },
		releases: [
			{ id: 3, tag_name: "v2026.10.22.0", draft: false },
			{ id: 7, tag_name: "v2026.10.22.1", draft: true },
		],
	});
	const result = await publishRelease(release(), options(fn));
	assert.equal(result.outcome, "published-draft");
	assert.equal(result.createdTag, false);
	const writes = calls.filter((call) => call.method !== "GET");
	assert.equal(writes.length, 1);
	assert.equal(writes[0].method, "PATCH");
	assert.equal(writes[0].path, "/releases/7");
	assert.equal(writes[0].body.draft, false);
	assert.equal(writes[0].body.body, "Notes.\n");
	assert.equal(writes[0].body.make_latest, "true");
});

test("only the highest published calendar version is made latest", async () => {
	for (const [version, publishedVersion, makeLatest] of [
		["2026.10.22.1", "2026.10.23.0", "false"],
		["2026.10.22.9", "2026.10.22.10", "false"],
		["2026.10.22.10", "2026.10.22.9", "true"],
		["2026.10.23.0", "2026.10.22.10", "true"],
	]) {
		const { fn, calls } = fakeGitHub({
			releases: [
				{ id: 3, tag_name: `v${publishedVersion}`, draft: false, prerelease: false },
				{ id: 2, tag_name: "v2026.10.22.0", draft: false },
			],
		});
		await publishRelease(release({ version }), options(fn));
		const published = calls.find((call) => call.method === "POST" && call.path === "/releases");
		assert.equal(published.body.make_latest, makeLatest, `${version} after ${publishedVersion}`);
	}
});

test("drafts, prereleases and non-calendar tags do not determine latest", async () => {
	const { fn, calls } = fakeGitHub({
		releases: [
			{ id: 1, tag_name: "v2026.10.23.0", draft: true },
			{ id: 2, tag_name: "v2026.10.24.0", prerelease: true },
			{ id: 3, tag_name: "v0.5.0.1" },
			{ id: 4, tag_name: "nightly" },
		],
	});
	await publishRelease(release(), options(fn));
	assert.equal(calls.find((call) => call.method === "POST" && call.path === "/releases").body.make_latest, "true");
});

test("publishing a draft checks later pages for higher published versions", async () => {
	const draft = { id: 700, tag_name: "v2026.10.22.1", draft: true };
	const older = Array.from({ length: 99 }, (_, index) => ({ id: index + 1, tag_name: `v2025.01.01.${index}` }));
	const { fn, calls } = fakeGitHub({
		refs: { "v2026.10.22.1": { type: "commit", sha: SHA } },
		releases: [draft, ...older, { id: 701, tag_name: "v2026.10.23.0", draft: false }],
	});
	const result = await publishRelease(release(), options(fn));
	assert.equal(result.outcome, "published-draft");
	assert.ok(calls.some((call) => call.page === "2"));
	assert.equal(calls.find((call) => call.method === "PATCH").body.make_latest, "false");
});

test("an annotated tag on the same commit counts as this release", async () => {
	const { fn, calls } = fakeGitHub({
		refs: { "v2026.10.22.1": { type: "tag", sha: "1111111111111111111111111111111111111111" } },
		tagObjects: { "1111111111111111111111111111111111111111": { type: "commit", sha: SHA } },
	});
	const result = await publishRelease(release(), options(fn));
	assert.equal(result.outcome, "published");
	assert.ok(calls.some((call) => call.path === "/git/tags/1111111111111111111111111111111111111111"));
	assert.ok(!calls.some((call) => call.path === "/git/refs"));
});

test("a published release is never edited", async () => {
	const { fn, calls } = fakeGitHub({
		refs: { "v2026.10.22.1": { type: "commit", sha: SHA } },
		releases: [{ id: 9, tag_name: "v2026.10.22.1", draft: false, html_url: "https://example/r/9" }],
	});
	const result = await publishRelease(release(), options(fn));
	assert.deepEqual(result, {
		outcome: "already-published",
		tag: "v2026.10.22.1",
		createdTag: false,
		url: "https://example/r/9",
	});
	assert.deepEqual(
		calls.filter((call) => call.method !== "GET"),
		[],
	);
});

test("a tag on another commit means VERSION was not bumped: nothing is written", async () => {
	const { fn, calls } = fakeGitHub({ refs: { "v2026.10.22.1": { type: "commit", sha: OTHER_SHA } } });
	const result = await publishRelease(release(), options(fn));
	assert.deepEqual(result, { outcome: "not-bumped", tag: "v2026.10.22.1", taggedSha: OTHER_SHA });
	assert.deepEqual(
		calls.map((call) => call.method),
		["GET"],
	);
});

test("an older release on a later page is found, not duplicated", async () => {
	const many = Array.from({ length: 100 }, (_, index) => ({ id: index + 1, tag_name: `v2025.01.01.${index}` }));
	const { fn, calls } = fakeGitHub({
		refs: { "v2026.10.22.1": { type: "commit", sha: SHA } },
		releases: [...many, { id: 700, tag_name: "v2026.10.22.1", draft: true }],
	});
	const result = await publishRelease(release(), options(fn));
	assert.equal(result.outcome, "published-draft");
	assert.ok(calls.some((call) => call.page === "2"));
	assert.ok(calls.some((call) => call.method === "PATCH" && call.path === "/releases/700"));
});

test("a release list past the page cap fails closed without creating a release", async () => {
	const many = Array.from({ length: 100 }, (_, index) => ({ id: index + 1, tag_name: `v2025.01.01.${index}` }));
	const fn = async (url, init = {}) => {
		const path = new URL(String(url)).pathname;
		if (path.endsWith("/git/ref/tags/v2026.10.22.1"))
			return new Response(JSON.stringify({ object: { type: "commit", sha: SHA } }));
		if ((init.method ?? "GET") === "GET") return new Response(JSON.stringify(many));
		return new Response("{}", { status: 201 });
	};
	await assert.rejects(publishRelease(release(), options(fn)), /not creating a possible duplicate/);
});

test("a failed API call throws without leaking the token, and a bad VERSION writes nothing", async () => {
	const denied = async () => new Response("nope", { status: 403 });
	await assert.rejects(
		publishRelease(release(), { fetch: denied, token: "secret-tok", repo: "a/b" }),
		(error) => /failed with 403/.test(error.message) && !error.message.includes("secret-tok"),
	);
	const { fn, calls } = fakeGitHub();
	await assert.rejects(publishRelease(release({ version: "next" }), options(fn)), /not a calendar version/);
	assert.equal(calls.length, 0);
});

test("an invalid release list fails closed without publishing", async () => {
	const { fn, calls } = fakeGitHub({
		refs: { "v2026.10.22.1": { type: "commit", sha: SHA } },
	});
	const malformed = (url, init) =>
		new URL(String(url)).pathname.endsWith("/releases") ? new Response("{}") : fn(url, init);
	await assert.rejects(publishRelease(release(), options(malformed)), /invalid release list/);
	assert.ok(calls.every((call) => call.method === "GET"));
});

const successCheckRun = fixture("check-run-success").check_run;

test("manual publishing finds a successful production deploy of the exact commit", async () => {
	const { fn, calls } = fakeGitHub({ checkRuns: [successCheckRun] });
	const plan = await planManualRelease(SHA, options(fn));
	assert.deepEqual(plan, { sha: SHA, buildId: successCheckRun.external_id });
	assert.ok(calls.some((call) => call.method === "GET" && call.path === `/commits/${SHA}/check-runs`));
});

test("manual publishing rejects a SHA that is not a full 40-character commit SHA", async () => {
	let called = false;
	const fn = async () => {
		called = true;
		return new Response("{}");
	};
	for (const sha of ["", "abc123", "main", "A".repeat(40), `${SHA}0`]) {
		await assert.rejects(planManualRelease(sha, options(fn)), /not a full 40-character commit SHA/);
	}
	assert.equal(called, false);
});

test("manual publishing ignores check runs that are not a successful production deploy of kite", async () => {
	const otherSha = withCheck("check-run-success", { head_sha: OTHER_SHA }).check_run;
	const checkRuns = [
		fixture("check-run-preview").check_run,
		fixture("check-run-failure").check_run,
		fixture("check-run-other-app").check_run,
		fixture("check-run-relay-production").check_run,
		otherSha,
	];
	const { fn } = fakeGitHub({ checkRuns });
	await assert.rejects(planManualRelease(SHA, options(fn)), /No successful production deploy of kite found/);
});

test("manual publishing checks later pages of check runs", async () => {
	const filler = Array.from({ length: 100 }, (_, index) => ({
		...fixture("check-run-failure").check_run,
		id: index + 1,
	}));
	const { fn, calls } = fakeGitHub({ checkRuns: [...filler, successCheckRun] });
	const plan = await planManualRelease(SHA, options(fn));
	assert.equal(plan.sha, SHA);
	assert.ok(calls.some((call) => call.page === "2"));
});

test("manual publishing fails closed past the check run page cap", async () => {
	const filler = Array.from({ length: 1000 }, (_, index) => ({
		...fixture("check-run-failure").check_run,
		id: index + 1,
	}));
	const { fn, calls } = fakeGitHub({ checkRuns: filler });
	await assert.rejects(planManualRelease(SHA, options(fn)), /Check run history exceeds/);
	assert.equal(calls.filter((call) => call.method === "GET").length, 10);
});

test("manual publishing fails closed on an invalid check run list", async () => {
	const fn = async () => new Response("{}");
	await assert.rejects(planManualRelease(SHA, options(fn)), /invalid check run list/);
});

test("manual publishing reports a failed check run lookup without leaking the token", async () => {
	const denied = async () => new Response("nope", { status: 403 });
	await assert.rejects(
		planManualRelease(SHA, { fetch: denied, token: "secret-tok", repo: "example/kite" }),
		(error) => /failed with 403/.test(error.message) && !error.message.includes("secret-tok"),
	);
});

function fakeGit({ onMain = true, version = "2026.10.22.1\n", changelog = CHANGELOG, base = "v2026.10.22.0" } = {}) {
	return (...args) => {
		if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
			if (onMain) return "";
			throw new Error("not an ancestor");
		}
		if (args[0] === "show" && args[1].endsWith(":VERSION")) return version;
		if (args[0] === "show" && args[1].endsWith(":CHANGELOG.md")) return changelog;
		if (args[0] === "describe") return base;
		if (args[0] === "rev-list") return "root";
		throw new Error(`unexpected git ${args.join(" ")}`);
	};
}

const manualEnv = { GITHUB_TOKEN: "tok", GITHUB_REPOSITORY: "example/kite" };

async function runManual(fn, { git = fakeGit(), args = ["--sha", SHA], env = manualEnv, ...rest } = {}) {
	const logs = [];
	const errors = [];
	const code = await runReleasePublish({
		args,
		env,
		fetch: fn,
		git,
		subjects: () => ["feat(release): publish"],
		log: (line) => logs.push(line),
		error: (line) => errors.push(line),
		...rest,
	});
	return { code, logs, errors };
}

test("manual publishing tags and publishes the requested commit", async () => {
	const { fn, calls } = fakeGitHub({ checkRuns: [successCheckRun] });
	const { code, logs, errors } = await runManual(fn);
	assert.equal(code, 0);
	assert.deepEqual(errors, []);
	assert.match(logs.join("\n"), /Published v2026\.10\.22\.1/);
	const tag = calls.find((call) => call.method === "POST" && call.path === "/git/refs");
	assert.deepEqual(tag.body, { ref: "refs/tags/v2026.10.22.1", sha: SHA });
	const releaseCall = calls.find((call) => call.method === "POST" && call.path === "/releases");
	assert.equal(releaseCall.body.target_commitish, SHA);
});

test("manual publishing refuses a commit that is not on main", async () => {
	const { fn, calls } = fakeGitHub({ checkRuns: [successCheckRun] });
	const { code, errors } = await runManual(fn, { git: fakeGit({ onMain: false }) });
	assert.equal(code, 1);
	assert.match(errors.join("\n"), /not on the default branch/);
	assert.ok(calls.every((call) => call.method === "GET"));
});

test("manual publishing refuses a commit without a successful production deploy", async () => {
	const { fn, calls } = fakeGitHub({ checkRuns: [fixture("check-run-failure").check_run] });
	const { code, errors } = await runManual(fn);
	assert.equal(code, 1);
	assert.match(errors.join("\n"), /No successful production deploy of kite found/);
	assert.ok(calls.every((call) => call.method === "GET"));
});

test("manual publishing refuses a commit whose VERSION is already tagged elsewhere", async () => {
	const { fn, calls } = fakeGitHub({
		checkRuns: [successCheckRun],
		refs: { "v2026.10.22.1": { type: "commit", sha: OTHER_SHA } },
	});
	const { code, errors } = await runManual(fn);
	assert.equal(code, 1);
	assert.match(errors.join("\n"), /refusing to publish/);
	assert.ok(calls.every((call) => call.method === "GET"));
});

test("manual publishing leaves an already published release untouched", async () => {
	const { fn, calls } = fakeGitHub({
		checkRuns: [successCheckRun],
		refs: { "v2026.10.22.1": { type: "commit", sha: SHA } },
		releases: [{ id: 9, tag_name: "v2026.10.22.1", draft: false, html_url: "https://example/r/9" }],
	});
	const { code, logs } = await runManual(fn);
	assert.equal(code, 0);
	assert.match(logs.join("\n"), /already published/);
	assert.ok(calls.every((call) => call.method === "GET"));
});

test("manual publishing rejects a short SHA before calling GitHub", async () => {
	let called = false;
	const fn = async () => {
		called = true;
		return new Response("{}");
	};
	const { code, errors } = await runManual(fn, { args: ["--sha", "abc123"] });
	assert.equal(code, 2);
	assert.match(errors.join("\n"), /not a full 40-character commit SHA/);
	assert.equal(called, false);
});

test("manual publishing requires a token and repository", async () => {
	const { fn, calls } = fakeGitHub({ checkRuns: [successCheckRun] });
	const { code, errors } = await runManual(fn, { env: {} });
	assert.equal(code, 2);
	assert.match(errors.join("\n"), /GITHUB_TOKEN and GITHUB_REPOSITORY are required/);
	assert.equal(calls.length, 0);
});

test("release-publish requires exactly one of --event and --sha", async () => {
	const { code, errors } = await runManual(fakeGitHub().fn, { args: ["--event", "e.json", "--sha", SHA] });
	assert.equal(code, 2);
	assert.match(errors.join("\n"), /Usage:/);
});

test("event mode still publishes a successful production deploy", async () => {
	const { fn, calls } = fakeGitHub();
	const logs = [];
	const errors = [];
	const code = await runReleasePublish({
		args: ["--event", "event.json"],
		env: manualEnv,
		fetch: fn,
		git: fakeGit(),
		readFile: () => JSON.stringify(fixture("check-run-success")),
		subjects: () => ["feat(release): publish"],
		log: (line) => logs.push(line),
		error: (line) => errors.push(line),
	});
	assert.equal(code, 0);
	assert.deepEqual(errors, []);
	assert.match(logs.join("\n"), /Published v2026\.10\.22\.1/);
	assert.ok(calls.some((call) => call.method === "POST" && call.path === "/releases"));
});
