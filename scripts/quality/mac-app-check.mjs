// The web's file checks for the Mac app's own files (apps/macos and .github/workflows/macos.yml): Prettier, ESLint
// and the task marker policy, as scripts/quality/check.mjs and `npm run lint` apply them to everything else. Those
// leave the Mac app's files out because a pull request that touches only them skips the web jobs (ci.yml), so
// macos.yml runs this instead. `node scripts/quality/mac-app-check.mjs`, from the repository root.

import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { ESLint } from "eslint";
import prettier from "prettier";
import { isMacAppPath } from "../changed-areas.mjs";
import { findTodoMarkers, isScannedFile } from "./todo-utils.mjs";

const listed = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { encoding: "utf8" });
if (listed.status !== 0) throw new Error(listed.stderr);
const files = [...new Set(listed.stdout.split("\0").filter(Boolean))]
	.filter((file) => isMacAppPath(file) && existsSync(file))
	.sort();
let failed = false;

const unformatted = [];
for (const file of files) {
	const info = await prettier.getFileInfo(file, { ignorePath: ".prettierignore" });
	if (info.ignored || !info.inferredParser) continue;
	const contents = await fs.readFile(file, "utf8");
	if (!(await prettier.check(contents, { ...(await prettier.resolveConfig(file)), filepath: file })))
		unformatted.push(file);
}
if (unformatted.length) {
	failed = true;
	console.error(`${unformatted.length} file(s) are not formatted with Prettier. Run \`npx prettier --write <file>\`:`);
	for (const file of unformatted) console.error(`  ${file}`);
} else console.log("Formatting: the Mac app's files pass Prettier.");

// eslint.config.mjs ignores apps/macos so that `eslint .` leaves it alone; `ignore: false` lints it here with the
// same rules.
const scripts = files.filter((file) => /\.[cm]?[jt]sx?$/.test(file));
const eslint = new ESLint({ ignore: false });
const results = scripts.length ? await eslint.lintFiles(scripts) : [];
// Errors fail, warnings are shown, as with `npm run lint`.
const errors = results.reduce((sum, result) => sum + result.errorCount, 0);
const report = (await eslint.loadFormatter("stylish")).format(results);
if (report) (errors ? console.error : console.log)(report);
if (errors) failed = true;
else console.log(`ESLint: ${scripts.length} script(s) of the Mac app pass.`);

const unlinked = [];
for (const file of files) {
	if (!isScannedFile(file)) continue;
	const contents = await fs.readFile(file, "utf8");
	if (isScannedFile(file, contents))
		unlinked.push(...findTodoMarkers(contents, file).filter((marker) => marker.issue === null));
}
if (unlinked.length) {
	failed = true;
	console.error("Unlinked task markers need an issue reference, for example `(#123)` (docs/quality.md):");
	for (const marker of unlinked) console.error(`  ${marker.file}:${marker.line} ${marker.marker}`);
} else console.log("Task markers: every one in the Mac app links an issue.");

if (failed) process.exitCode = 1;
