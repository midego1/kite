import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = makeBundleDirectory("kite-reader-toolbar-overflow-test-");
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: [join(root, "src/components/message-actions/reader-toolbar-overflow-utils.ts")],
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	sourcemap: "inline",
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
});

const { readerInlineActionIds, wordlessTools } = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

test("the row holds Reply, Archive and Snooze in the order they are dropped last to first", () => {
	assert.deepEqual(readerInlineActionIds({ snoozable: true }), ["reply", "archive", "snooze"]);
});

test("Snooze only exists where the message can be snoozed", () => {
	assert.deepEqual(readerInlineActionIds({ snoozable: false }), ["reply", "archive"]);
});

test("a draft has no Reply", () => {
	assert.deepEqual(readerInlineActionIds({ snoozable: false, draft: true }), ["archive"]);
});

test("Forward is the first to go back into the menu, and never a draft's", () => {
	assert.deepEqual(readerInlineActionIds({ snoozable: true, forward: true }), [
		"reply",
		"archive",
		"snooze",
		"forward",
	]);
	assert.deepEqual(readerInlineActionIds({ snoozable: false, draft: true, forward: true }), ["archive"]);
});

test("tools lose their words one by one from the end of the row, only as far as needed", () => {
	const widths = { reply: 142, forward: 121, archive: 115, trash: 115, snooze: 109 };
	const tools = Object.entries(widths).map(([id, width]) => ({ id, width }));
	// More actions and the gaps.
	const wordless = (room) => [...wordlessTools(room, 56, 36, tools)];
	assert.deepEqual(wordless(658), []);
	assert.deepEqual(wordless(657.6), []);
	assert.deepEqual(wordless(657), ["snooze"]);
	assert.deepEqual(wordless(544), ["snooze", "trash"]);
	assert.deepEqual(wordless(100), ["snooze", "trash", "archive", "forward", "reply"]);
	// A tool this message does not have is skipped.
	assert.deepEqual(
		[
			...wordlessTools(
				400,
				52,
				36,
				tools.filter(({ id }) => id !== "snooze"),
			),
		],
		["trash", "archive"],
	);
});
