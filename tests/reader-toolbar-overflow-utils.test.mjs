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

const { readerInlineActionIds } = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

test("the row holds Reply, Archive and Snooze in the order they are dropped last to first", () => {
	assert.deepEqual(readerInlineActionIds({ snoozable: true }), ["reply", "archive", "snooze"]);
});

test("Snooze only exists where the message can be snoozed", () => {
	assert.deepEqual(readerInlineActionIds({ snoozable: false }), ["reply", "archive"]);
});

test("a draft has no Reply", () => {
	assert.deepEqual(readerInlineActionIds({ snoozable: false, draft: true }), ["archive"]);
});
