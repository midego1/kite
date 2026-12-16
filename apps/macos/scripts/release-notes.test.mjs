import assert from "node:assert/strict";
import test from "node:test";

import { checkItem } from "./appcast.mjs";
import { headingName, releaseNotes, VERSION_PATTERN } from "./release-notes.mjs";

const changelog = [
	"# Kite for macOS: changelog",
	"",
	"## Unreleased",
	"",
	"### Added",
	"",
	"- Something new.",
	"",
	"## 0.3.0-beta.1",
	"",
	"- A test version.",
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
	assert.equal(releaseNotes(changelog, "0.3.0-beta.1"), "- A test version.");
	assert.equal(releaseNotes(changelog, "Unreleased"), "### Added\n\n- Something new.");
});

test("a version without a section, or with an empty one, is refused", () => {
	assert.throws(() => releaseNotes(changelog, "0.3.0"), /no section "## 0.3.0"/);
	assert.throws(() => releaseNotes(changelog, "0.1.1"), /no section/, "0.1.1 is not 0.1.10");
	assert.throws(() => releaseNotes("## 0.4.0\n\n## 0.3.0\n- x\n", "0.4.0"), /is empty/);
});

test("only a plain version is looked up, and it is never read as a pattern", () => {
	for (const version of ["0.2.*", "0.2.0|0.1.10", "(.*)", "0.2.0 ", "unreleased", "", undefined]) {
		assert.throws(() => releaseNotes(changelog, version), /expected a version/);
	}
	assert.equal(headingName("## [0.2.0] (2027-01-04)"), "0.2.0");
	assert.equal(headingName("## Unreleased"), "Unreleased");
	assert.equal(headingName("### 0.2.0"), null);
});

test("the versions the feed accepts are the ones the notes are found for", () => {
	const valid = { build: 1, channel: "stable", url: "https://example.net/K.zip", signature: "c2ln", length: 1 };
	for (const version of ["0.2.0", "0.3.0-beta.1", "1.0.0-rc.2"]) {
		assert.ok(VERSION_PATTERN.test(version), version);
		assert.doesNotThrow(() => checkItem({ ...valid, version, bundleId: "net.midego.kite" }), version);
	}
	for (const version of ["0.2", "0.2.0+1", "v0.2.0"]) {
		assert.ok(!VERSION_PATTERN.test(version), version);
		assert.throws(() => checkItem({ ...valid, version, bundleId: "net.midego.kite" }), /bad version/, version);
	}
});
