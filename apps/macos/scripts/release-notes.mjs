// The release notes of one version of the Mac app: its section of apps/macos/CHANGELOG.md ("## 0.2.0", optionally
// followed by a date), without the heading, for the GitHub release a `macos-v*` tag makes (macos-release.yml).
//
//   node scripts/release-notes.mjs 0.2.0 [CHANGELOG.md]
//
// Fails when the changelog has no section for the version, or an empty one, so a tag cannot be released with the
// entries still under "Unreleased".

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** A version as the changelog names it: 0.2.0. */
export const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

/** The version a changelog heading names ("## 0.2.0", "## [0.2.0]", "## 0.2.0 (2027-01-04)"), or null. */
export function headingVersion(line) {
	if (!line.startsWith("## ")) return null;
	const [word] = line.slice(3).trim().split(/\s/, 1);
	const version = word.startsWith("[") && word.endsWith("]") ? word.slice(1, -1) : word;
	return VERSION_PATTERN.test(version) ? version : null;
}

/** The body of the section for `version`, trimmed. The version is compared as text, never made into a pattern. */
export function releaseNotes(changelog, version) {
	if (!VERSION_PATTERN.test(version)) throw new Error(`expected a version such as 0.2.0, got ${version}`);
	const lines = changelog.split(/\r?\n/);
	const start = lines.findIndex((line) => headingVersion(line) === version);
	if (start < 0)
		throw new Error(`the changelog has no section "## ${version}"; move the entries under "Unreleased" there`);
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
