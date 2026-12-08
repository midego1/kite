import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = makeBundleDirectory("kite-compose-validation-");
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: [join(root, "src/components/compose/compose-validation-utils.ts")],
	outfile: join(outDir, "utils.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	alias: { "@": join(root, "src") },
	logLevel: "silent",
});
const { composeProblem } = await import(pathToFileURL(join(outDir, "utils.mjs")).href);

const ready = {
	to: ["maya@example.com"],
	cc: [],
	bcc: [],
	html: "<p>Hello</p>",
	quotedHtml: null,
	scheduleInvalid: false,
	scheduledAt: null,
};
const problem = (change) => composeProblem({ ...ready, ...change });

test("a complete message has no problem", () => {
	assert.equal(composeProblem(ready), null);
	assert.equal(problem({ html: "", quotedHtml: "<blockquote>Earlier</blockquote>" }), null);
});

test("the address row at fault is named, To first", () => {
	assert.deepEqual(problem({ to: [], cc: ["nope"] }), { field: "to", message: "Add at least one recipient" });
	for (const field of ["to", "cc", "bcc"]) {
		assert.deepEqual(problem({ [field]: ["nope"] }), {
			field,
			message: '"nope" is not a valid email address',
		});
	}
});

test("an empty message and a passed send time belong to no row", () => {
	assert.deepEqual(problem({ html: "<p><br></p>" }), { field: null, message: "Write a message before sending" });
	for (const change of [{ scheduleInvalid: true }, { scheduledAt: new Date(Date.now() - 3_600_000) }]) {
		const found = problem(change);
		assert.equal(found.field, null);
		assert.equal(found.closePreview, true);
	}
});
