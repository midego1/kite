import assert from "node:assert/strict";
import test from "node:test";

import { releaseNotes } from "./release-notes.mjs";

const changelog = [
	"# Kite for macOS: changelog",
	"",
	"## Unreleased",
	"",
	"### Added",
	"",
	"- Something new.",
	"",
	"## 0.2.0 (2027-01-04)",
	"",
	"### Fixed",
	"",
	"- Something fixed.",
	"",
	"## 0.1.10",
	"",
	"- The first.",
	"",
].join("\n");

test("a version's section, without its heading and up to the next one", () => {
	assert.equal(releaseNotes(changelog, "0.2.0"), "### Fixed\n\n- Something fixed.");
	assert.equal(releaseNotes(changelog, "0.1.10"), "- The first.");
});

test("a version without a section, or with an empty one, is refused", () => {
	assert.throws(() => releaseNotes(changelog, "0.3.0"), /no section "## 0.3.0"/);
	assert.throws(() => releaseNotes(changelog, "0.1.1"), /no section/, "0.1.1 is not 0.1.10");
	assert.throws(() => releaseNotes("## 0.4.0\n\n## 0.3.0\n- x\n", "0.4.0"), /is empty/);
});
