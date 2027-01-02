import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { summarizeZap } from "../scripts/ci/zap-summary.mjs";
import { DEFAULT_TASKS } from "../scripts/quality/timings-utils.mjs";

/** The npm scripts `task` comes down to: one that only runs others (`npm run a && npm run b`) counts as those. */
function expandTask(task, scripts) {
	const parts = scripts[task].split(" && ").map((command) => /^npm run ([\w:]+)$/.exec(command)?.[1]);
	return parts.every(Boolean) ? parts.flatMap((part) => expandTask(part, scripts)) : [task];
}

test("the jobs of ci.yml together run every task of check:mission exactly once", () => {
	const yaml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
	const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	const expand = (tasks) => tasks.flatMap((task) => expandTask(task, scripts)).sort();
	const parts = [...yaml.matchAll(/^ {12}tasks: (.+)$/gm)].map((match) => match[1].split(" "));
	assert.equal(parts.length, 3);
	assert.match(yaml, /^ {8}run: npm run quality:timings -- \$\{\{ matrix\.tasks \}\}$/m);
	assert.match(yaml, /^ {8}run: npm run quality:timings -- build:node$/m);
	assert.match(yaml, /^ {8}run: npm run quality:timings -- test:e2e:pair$/m);
	// `bundles` only prepares the generated files the tests import.
	const tasks = parts.flat().filter((task) => task !== "bundles");
	assert.deepEqual(expand([...tasks, "build:node", "test:e2e"]), expand(DEFAULT_TASKS));
});

test("the E2E job name, matrix and E2E_PAIR agree on the number of shards", () => {
	const yaml = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
	const shards = /^ +shard: \[([\d, ]+)\]$/m.exec(yaml)[1].split(", ").map(Number);
	assert.deepEqual(
		shards,
		Array.from({ length: shards.length }, (_, index) => index + 1),
	);
	assert.ok(yaml.includes(`\n    name: E2E (shard \${{ matrix.shard }} of ${shards.length})\n`));
	assert.ok(yaml.includes(`\n          E2E_PAIR: \${{ matrix.shard }}/${shards.length}\n`));
});

test("release.yml checks that an existing release is a draft before editing it", () => {
	const yaml = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
	const edit = yaml.indexOf("gh release edit");
	const draftCheck = yaml.indexOf("isDraft");
	assert.ok(draftCheck !== -1 && draftCheck < edit, "isDraft must be read before gh release edit");
	assert.doesNotMatch(yaml, /gh release edit[^\n]*--draft=false/);
});

test("summarizeZap reports WARN, FAIL, IGNORE and PASS dispositions from the baseline log", () => {
	const log = "FAIL-NEW: 1\tFAIL-INPROG: 0\tWARN-NEW: 3\tWARN-INPROG: 2\tINFO: 0\tIGNORE: 4\tPASS: 55\n";
	const out = summarizeZap({ log, report: null });
	assert.match(out, /\| FAIL \| 1 \|/);
	assert.match(out, /\| WARN \| 5 \|/);
	assert.match(out, /\| IGNORE \| 4 \|/);
	assert.match(out, /\| PASS \| 55 \|/);
	assert.doesNotMatch(out, /High \(FAIL\)/);
});

test("summarizeZap lists WARN rules from the JSON report and handles a missing log", () => {
	const report = {
		site: [{ alerts: [{ pluginid: "10038", alert: "CSP Header Not Set", riskdesc: "Medium (High)" }] }],
	};
	const out = summarizeZap({ log: "", report });
	assert.match(out, /10038/);
	assert.match(out, /Medium/);
	assert.match(out, /no disposition totals/i);
});
