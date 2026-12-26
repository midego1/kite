import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { environmentWithoutCoverage } from "./support/child-environment.mjs";

test("a child given this environment collects no coverage, also in a coverage run", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "kite-child-environment-"));
	const before = process.env.NODE_V8_COVERAGE;
	process.env.NODE_V8_COVERAGE = directory;
	t.after(() => {
		if (before === undefined) delete process.env.NODE_V8_COVERAGE;
		else process.env.NODE_V8_COVERAGE = before;
		rmSync(directory, { recursive: true, force: true });
	});
	const script = "process.stdout.write(JSON.stringify([process.env.NODE_V8_COVERAGE, process.env.NODE_TEST_CONTEXT]))";
	const output = execFileSync(process.execPath, ["-e", script], {
		encoding: "utf8",
		env: environmentWithoutCoverage(),
	});
	assert.deepEqual(JSON.parse(output), [null, null]);
	assert.deepEqual(readdirSync(directory), []);
});
