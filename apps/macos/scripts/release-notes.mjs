// The release notes of one version of the Mac app: its section of apps/macos/CHANGELOG.md ("## 0.2.0", optionally
// followed by a date), without the heading. publish-update.sh puts them in the signed appcast (a Stable update gets
// its version's section, a Beta the "Unreleased" one), and a `macos-v*` tag's GitHub release uses them too.
//
//   node scripts/release-notes.mjs 0.2.0 [CHANGELOG.md]
//   node scripts/release-notes.mjs Unreleased [CHANGELOG.md]
//
// Fails when the changelog has no such section, or an empty one, so a tag cannot be released with the entries still
// under "Unreleased". The version is compared as text, never made into a pattern.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** A version as the app and its feed name it (appcast.mjs `checkItem`): 0.2.0, or 0.3.0-beta.1. */
export const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
/** The section of what is not released yet. */
export const UNRELEASED = "Unreleased";

/** What a changelog heading names ("## 0.2.0", "## [0.2.0]", "## 0.2.0 (2027-01-04)", "## Unreleased"), or null. */
export function headingName(line) {
	if (!line.startsWith("## ")) return null;
	const [word] = line.slice(3).trim().split(/\s/, 1);
	const name = word.startsWith("[") && word.endsWith("]") ? word.slice(1, -1) : word;
	return name === UNRELEASED || VERSION_PATTERN.test(name) ? name : null;
}

/** The body of the section for `version` (or "Unreleased"), trimmed. */
export function releaseNotes(changelog, version) {
	if (version !== UNRELEASED && !VERSION_PATTERN.test(version)) {
		throw new Error(`expected a version such as 0.2.0, or Unreleased, got ${version}`);
	}
	const lines = changelog.split(/\r?\n/);
	const start = lines.findIndex((line) => headingName(line) === version);
	if (start < 0) {
		throw new Error(`the changelog has no section "## ${version}"; move the entries under "Unreleased" there`);
	}
	const end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
	const body = lines
		.slice(start + 1, end < 0 ? undefined : end)
		.join("\n")
		.trim();
	if (!body) throw new Error(`the changelog's section "## ${version}" is empty`);
	return body;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const [version, path] = process.argv.slice(2);
	try {
		const file = path ?? join(dirname(fileURLToPath(import.meta.url)), "..", "CHANGELOG.md");
		console.log(releaseNotes(readFileSync(file, "utf8"), version));
	} catch (error) {
		console.error(`release-notes: ${error.message}`);
		process.exit(1);
	}
}
