import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import ts from "typescript";
import { expectedTokens, TARGET } from "../apps/macos/scripts/gen-tokens.mjs";
import { isMacAppPath, MAC_APP_PATHS, touchesMacApp } from "../scripts/changed-areas.mjs";

const root = new URL("../", import.meta.url);

// The Mac app's design tokens are generated from the web's (apps/macos/scripts/gen-tokens.mjs). This runs with the
// web's tests, so a pull request that changes glass.css or LABEL_COLORS fails here until tokens.rs is regenerated,
// instead of leaving the next Mac pull request to fail on a drift it did not cause.
test("the Mac app's tokens.rs is what glass.css and LABEL_COLORS give", () => {
	assert.ok(
		readFileSync(TARGET, "utf8") === expectedTokens(),
		"apps/macos/crates/kite-glass/src/tokens.rs is out of date. Run: node apps/macos/scripts/gen-tokens.mjs",
	);
});

// The Agenda's repeat rules are a port of the web's (kite_core::calendar::expand), tested against fixtures the web's
// own code writes (apps/macos/scripts/gen-calendar-fixtures.mjs). Like the tokens, a web pull request that changes
// the rules fails here until the fixtures are written again. In a process of its own: the script registers module
// hooks to run the TypeScript sources.
test("the Mac app's calendar fixtures are what the web's repeat rules give", () => {
	const script = new URL("apps/macos/scripts/gen-calendar-fixtures.mjs", root);
	const run = spawnSync(process.execPath, ["--experimental-strip-types", fileURLToPath(script), "--check"], {
		encoding: "utf8",
	});
	assert.equal(run.status, 0, run.stderr || run.stdout);
});

test("touchesMacApp is true when any changed file is the Mac app's", () => {
	assert.equal(touchesMacApp(["src/app/glass.css", "apps/macos/crates/kite-glass/src/tokens.rs"]), true);
	assert.equal(touchesMacApp([".github/workflows/macos.yml"]), true);
	assert.equal(touchesMacApp(["src/app/glass.css", "apps/macos-gpui-spike/README.md"]), false);
	assert.equal(touchesMacApp(["", ".github/workflows/ci.yml"]), false);
	assert.equal(touchesMacApp([]), false);
});

// A pull request that touches only MAC_APP_PATHS skips the web jobs (ci.yml), so the web checks must not read those
// files: a problem in one would merge unseen and then fail main's own run. scripts/quality/check.mjs filters them with
// isMacAppPath; these cover ESLint and tsconfig, which keep their own lists.
test("ESLint leaves the Mac app's files to macos.yml", async () => {
	const eslint = new ESLint({ cwd: new URL(".", root).pathname });
	for (const prefix of MAC_APP_PATHS.filter((path) => path.endsWith("/"))) {
		for (const file of ["scripts/gen-tokens.mjs", "resources/editor/editor.ts"]) {
			assert.equal(await eslint.isPathIgnored(`${prefix}${file}`), true, `${prefix}${file}`);
			assert.equal(isMacAppPath(`${prefix}${file}`), true);
		}
	}
	assert.equal(await eslint.isPathIgnored("scripts/changed-areas.mjs"), false);
});

test("tsconfig.json leaves TypeScript under the Mac app out of typecheck and the Node build", () => {
	const dir = mkdtempSync(join(tmpdir(), "kite-tsconfig-"));
	try {
		writeFileSync(join(dir, "tsconfig.json"), readFileSync(new URL("tsconfig.json", root)));
		for (const file of ["src/app/page.ts", "apps/macos/resources/editor/editor.ts", "apps/other/index.ts"]) {
			mkdirSync(join(dir, file, ".."), { recursive: true });
			writeFileSync(join(dir, file), "export {};\n");
		}
		const { config } = ts.readConfigFile(join(dir, "tsconfig.json"), ts.sys.readFile);
		const parsed = ts.parseJsonConfigFileContent(config, ts.sys, dir);
		const included = parsed.fileNames.map((file) => file.slice(dir.length + 1)).sort();
		assert.deepEqual(included, ["apps/other/index.ts", "src/app/page.ts"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
