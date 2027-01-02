import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	assignShards,
	buildGroups,
	collectTests,
	formatTestList,
	isParallelFile,
	mergeTimings,
	pairSlices,
	parseShard,
	timingsFromReports,
} from "../scripts/quality/e2e-shard-utils.mjs";

const spec = (title, duration) => ({
	title,
	tests: [{ projectName: "chromium", results: duration === undefined ? [] : [{ status: "passed", duration }] }],
});

const report = {
	suites: [
		{
			title: "01-a.spec.ts",
			file: "01-a.spec.ts",
			specs: [spec("first", 1000), spec("second", 3000)],
			suites: [],
		},
		{
			title: "23-p.spec.ts",
			file: "23-p.spec.ts",
			specs: [spec("top", 9000)],
			suites: [{ title: "group", specs: [spec("slow", 20_000), spec("quick", 400)], suites: [] }],
		},
	],
};

test("E2E_SHARD is parsed and refused when malformed", () => {
	assert.deepEqual(parseShard("2/8"), { current: 2, total: 8 });
	for (const value of [undefined, "", "8", "0/4", "5/4", "a/b"]) assert.throws(() => parseShard(value));
});

test("only a top-level parallel configure splits a file per test", () => {
	assert.equal(isParallelFile('import x;\ntest.describe.configure({ mode: "parallel" });\n'), true);
	assert.equal(isParallelFile('test.describe("x", () => {\n\ttest.describe.configure({ mode: "parallel" });\n'), false);
	assert.equal(isParallelFile('test.describe.configure({ mode: "serial" });'), false);
	assert.equal(isParallelFile(readFileSync("e2e/23-auto-agent.spec.ts", "utf8")), true);
});

test("tests are flattened with their describe path and last recorded duration", () => {
	const tests = collectTests(report);
	assert.deepEqual(
		tests.map((t) => [t.key, t.durationMs]),
		[
			["01-a.spec.ts › first", 1000],
			["01-a.spec.ts › second", 3000],
			["23-p.spec.ts › top", 9000],
			["23-p.spec.ts › group › slow", 20_000],
			["23-p.spec.ts › group › quick", 400],
		],
	);
	assert.deepEqual(timingsFromReports([report])["23-p.spec.ts › group › quick"], 400);
});

test("a test in several reports gets its median duration, whatever the order of the reports", () => {
	const run = (duration) => ({ suites: [{ file: "x.spec.ts", specs: [spec("same", duration)], suites: [] }] });
	const reports = [run(9000), run(1000), run(2040)];
	assert.deepEqual(timingsFromReports(reports), { "x.spec.ts › same": 2000 });
	assert.deepEqual(timingsFromReports(reports.reverse()), { "x.spec.ts › same": 2000 });
});

test("a median of an even number of timings lies between the two middle ones", () => {
	const run = (duration) => ({ suites: [{ file: "x.spec.ts", specs: [spec("same", duration)], suites: [] }] });
	assert.deepEqual(timingsFromReports([run(9000), run(1000)]), { "x.spec.ts › same": 5000 });
	assert.deepEqual(timingsFromReports([run(1000), run(8000), run(2000), run(3000)]), { "x.spec.ts › same": 2500 });
	// A new test counts as that median too.
	const groups = buildGroups(collectTests(run(1)), new Set(), { a: 1000, b: 9000 });
	assert.equal(groups[0].durationMs, 5000);
});

test("written timings drop tests that are gone and give one that always needs a retry its cost", () => {
	const retried = (title, ...statuses) => ({
		title,
		tests: [{ results: statuses.map((status) => ({ status, duration: 2000 })) }],
	});
	const specs = [
		spec("measured", 3000),
		retried("flaky", "failed", "passed"),
		retried("timed before", "failed", "passed"),
		retried("broken", "failed", "failed"),
	];
	const reports = [{ suites: [{ file: "x.spec.ts", specs, suites: [] }] }];
	const key = (title) => `x.spec.ts › ${title}`;
	const existing = { [key("measured")]: 1000, [key("timed before")]: 500, [key("removed")]: 700, [key("kept")]: 800 };
	const listed = ["measured", "flaky", "timed before", "broken", "kept"].map(key);
	assert.deepEqual(mergeTimings(existing, reports, listed), {
		[key("flaky")]: 4000,
		[key("kept")]: 800,
		[key("measured")]: 3000,
		[key("timed before")]: 500,
	});
});

test("failed, retried and left-out tests give no duration, a test that is always skipped does", () => {
	const run = (title, expectedStatus, ...results) => ({
		title,
		tests: [{ expectedStatus, results: results.map(([status, duration]) => ({ status, duration })) }],
	});
	const specs = [
		run("passed", "passed", ["passed", 1000]),
		run("failed", "passed", ["failed", 15_000]),
		run("flaky", "passed", ["failed", 15_000], ["passed", 3000]),
		run("left out", "passed", ["skipped", 0]),
		run("skipped", "skipped", ["skipped", 0]),
	];
	assert.deepEqual(timingsFromReports([{ suites: [{ file: "x.spec.ts", specs, suites: [] }] }]), {
		"x.spec.ts › passed": 1000,
		"x.spec.ts › skipped": 0,
	});
});

test("a title the test list cannot select is refused instead of silently dropped", () => {
	const bad = { suites: [{ file: "x.spec.ts", specs: [spec("a › b", 1)], suites: [] }] };
	assert.throws(() => collectTests(bad), /cannot be sharded/);
	const padded = { suites: [{ file: "x.spec.ts", specs: [spec("trailing ", 1)], suites: [] }] };
	assert.throws(() => collectTests(padded), /cannot be sharded/);
});

test("a normal file is one group, a parallel file one group per test, unknown tests count as the median", () => {
	const tests = collectTests(report);
	const timings = { "01-a.spec.ts › first": 1000, "23-p.spec.ts › top": 9000, "23-p.spec.ts › group › slow": 20_000 };
	const groups = buildGroups(tests, new Set(["23-p.spec.ts"]), timings);
	assert.deepEqual(
		groups.map((g) => [g.file, g.titlePath, g.tests, g.durationMs]),
		[
			["01-a.spec.ts", [], 2, 1000 + 9000],
			["23-p.spec.ts", ["top"], 1, 9000],
			["23-p.spec.ts", ["group", "slow"], 1, 20_000],
			["23-p.spec.ts", ["group", "quick"], 1, 9000],
		],
	);
});

test("every group lands in exactly one shard, the load is balanced and the plan ignores input order", () => {
	const groups = Array.from({ length: 40 }, (_, i) => ({
		id: `g${String(i).padStart(2, "0")}`,
		project: "chromium",
		file: `f${i}.spec.ts`,
		titlePath: [],
		tests: 1,
		durationMs: ((i * 7919) % 97) * 100 + 100,
	}));
	const shards = assignShards(groups, 6);
	const placed = shards.flatMap((s) => s.groups.map((g) => g.id)).sort();
	assert.deepEqual(placed, groups.map((g) => g.id).sort());
	const loads = shards.map((s) => s.durationMs);
	assert.ok(Math.max(...loads) - Math.min(...loads) <= Math.max(...groups.map((g) => g.durationMs)));
	const reversed = assignShards([...groups].reverse(), 6);
	assert.deepEqual(
		reversed.map((s) => s.groups.map((g) => g.id)),
		shards.map((s) => s.groups.map((g) => g.id)),
	);
});

test("more shards than groups leaves the extra shards empty", () => {
	const shards = assignShards([{ id: "a", durationMs: 5, tests: 1 }], 3);
	assert.deepEqual(
		shards.map((s) => s.tests),
		[1, 0, 0],
	);
});

test("the test list selects whole files or single tests by title path", () => {
	const lines = formatTestList([
		{ project: "chromium", file: "23-p.spec.ts", titlePath: ["group", "slow"] },
		{ project: "chromium", file: "01-a.spec.ts", titlePath: [] },
	]);
	assert.equal(lines, "[chromium] › 01-a.spec.ts\n[chromium] › 23-p.spec.ts › group › slow\n");
});

test("e2e/timings.json is sorted and holds whole-millisecond durations", () => {
	const timings = JSON.parse(readFileSync("e2e/timings.json", "utf8"));
	const keys = Object.keys(timings);
	assert.ok(keys.length > 100);
	assert.deepEqual(
		keys,
		[...keys].sort((a, b) => a.localeCompare(b)),
	);
	for (const value of Object.values(timings)) assert.ok(Number.isInteger(value) && value >= 0);
});

test("pairSlices gives job N slices 2N-1 and 2N, on ports that stay clear of each other's fakes", () => {
	assert.deepEqual(pairSlices("1/12"), [
		{ slice: 1, shard: "1/24", port: 3200 },
		{ slice: 2, shard: "2/24", port: 3300 },
	]);
	assert.deepEqual(
		pairSlices("12/12").map((entry) => entry.shard),
		["23/24", "24/24"],
	);
	assert.throws(() => pairSlices("13/12"));
	assert.throws(() => pairSlices(undefined));
	const seen = Array.from({ length: 12 }, (_, index) =>
		pairSlices(`${index + 1}/12`).map((entry) => entry.slice),
	).flat();
	assert.deepEqual(
		seen,
		Array.from({ length: 24 }, (_, index) => index + 1),
	);
});
