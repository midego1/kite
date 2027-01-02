import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = makeBundleDirectory("kite-reading-layout-test-");
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: [join(root, "src/components/messages/reading-layout-utils.ts")],
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	sourcemap: "inline",
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
});

const helpers = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

test("new users get the reading pane on the right", () => {
	assert.equal(helpers.parseReadingPaneMode(null, null), "right");
	assert.equal(helpers.DEFAULT_READING_PANE_MODE, "right");
});

test("a stored reading pane wins over the legacy two-column switch", () => {
	assert.equal(helpers.parseReadingPaneMode("below", "off"), "below");
	assert.equal(helpers.parseReadingPaneMode("none", "on"), "none");
	assert.equal(helpers.parseReadingPaneMode("right", "off"), "right");
});

test("the legacy two-column switch migrates to Right or No split", () => {
	assert.equal(helpers.parseReadingPaneMode(null, "on"), "right");
	assert.equal(helpers.parseReadingPaneMode(null, "off"), "none");
	assert.equal(helpers.parseReadingPaneMode("garbage", "off"), "none");
	assert.equal(helpers.parseReadingPaneMode("garbage", "garbage"), "right");
});

test("density falls back to Default for unknown values", () => {
	assert.equal(helpers.parseMessageListDensity(null), "default");
	assert.equal(helpers.parseMessageListDensity("tiny"), "default");
	for (const density of ["default", "comfortable", "compact"]) {
		assert.equal(helpers.parseMessageListDensity(density), density);
	}
});

test("stacked rows show the snippet line only in comfortable density, as Zero's rows show sender and subject", () => {
	assert.equal(helpers.getStackedRowDensity("compact").showPreview, false);
	assert.equal(helpers.getStackedRowDensity("default").showPreview, false);
	assert.equal(helpers.getStackedRowDensity("comfortable").showPreview, true);
	const heights = ["compact", "default", "comfortable"].map(
		(density) => helpers.getWideRowDensity(density).rowClassName,
	);
	assert.equal(new Set(heights).size, 3);
});

test("every option list matches its type guard", () => {
	assert.deepEqual(
		helpers.readingPaneOptions(false).map((option) => option.value),
		["none", "right", "below"],
	);
	assert.ok(helpers.readingPaneOptions(false).every((option) => helpers.isReadingPaneMode(option.value)));
	for (const glass of [false, true]) {
		const values = helpers.densitySetting(glass).options.map((option) => option.value);
		// Both designs name the same three stored values, so a choice made in one still counts in the other.
		assert.deepEqual([...values].sort(), ["comfortable", "compact", "default"]);
	}
	assert.deepEqual(
		helpers.densitySetting(true).options.map((option) => option.label),
		["lines|Automatic", "Two lines", "Three lines"],
	);
});

test("rows show compact labels unless the stored choice says otherwise", () => {
	assert.equal(helpers.DEFAULT_MESSAGE_LABELS, "compact");
	assert.equal(helpers.parseMessageListLabels(null), "compact");
	assert.equal(helpers.parseMessageListLabels("wide"), "compact");
	for (const mode of ["compact", "full", "off"]) assert.equal(helpers.parseMessageListLabels(mode), mode);
	assert.deepEqual(
		helpers.MESSAGE_LABEL_OPTIONS.map((option) => option.value),
		["compact", "full", "off"],
	);
	assert.equal(helpers.MESSAGE_LABELS_STORAGE_KEY, "kite-message-labels");
});
