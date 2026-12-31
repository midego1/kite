import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { root } from "./support/modules-bundle.mjs";

// A reply whose draft takes long to make (late-reply.ts) opens only when nothing else was started meanwhile.
const outDir = makeBundleDirectory("kite-late-reply-");
after(() => rmSync(outDir, { recursive: true, force: true }));
const dom = new JSDOM("<input id='field'>", { url: "https://mail.example.com/inbox/m1" });
for (const key of ["window", "document", "localStorage", "CustomEvent", "HTMLElement"])
	globalThis[key] = key === "window" ? dom.window : dom.window[key];
await build({
	stdin: {
		contents: `export * from "./src/components/compose/late-reply.ts";
			export { draftSeen } from "./src/components/compose/draft-versions.ts";`,
		resolveDir: root,
		sourcefile: "late-reply-entry.js",
	},
	outfile: join(outDir, "late-reply.mjs"),
	bundle: true,
	sourcemap: "inline",
	platform: "browser",
	format: "esm",
	alias: { "@": join(root, "src") },
	logLevel: "silent",
});
const { openReplyWhenMade, composerAsked, draftSeen } = await import(
	pathToFileURL(join(outDir, "late-reply.mjs")).href
);

const requests = [];
beforeEach(() => {
	requests.length = 0;
	dom.window.history.replaceState(null, "", "/inbox/m1");
	globalThis.fetch = async (url, init) => {
		requests.push(`${init?.method} ${url}`);
		return Response.json({ ok: true });
	};
});

/** Presses Reply; `made` answers with the draft, and the result says which drafts were opened. */
function pressReply(opened) {
	let made;
	const done = openReplyWhenMade(
		() => new Promise((resolve) => (made = resolve)),
		(id) => opened.push(id),
	);
	return async (id) => {
		made(id);
		await done;
	};
}

test("a reply opens when its draft is made, however long that took", async () => {
	const opened = [];
	await pressReply(opened)("draft_1");
	assert.deepEqual([opened, requests], [["draft_1"], []]);
});

for (const [name, goOn] of [
	["another composer was opened", () => composerAsked()],
	["another message was opened", () => dom.window.history.replaceState(null, "", "/inbox/m2")],
	[
		"something was typed",
		() => document.getElementById("field").dispatchEvent(new dom.window.Event("input", { bubbles: true })),
	],
])
	test(`it does not open once ${name}, and its empty draft is deleted`, async () => {
		const opened = [];
		const made = pressReply(opened);
		goOn();
		await made("draft_1");
		assert.deepEqual([opened, requests], [[], ["DELETE /api/drafts/draft_1"]]);
	});

test("of two replies the one asked for last opens, whichever is made first", async () => {
	const opened = [];
	const first = pressReply(opened);
	const second = pressReply(opened);
	await second("draft_2");
	await first("draft_1");
	assert.deepEqual([opened, requests], [["draft_2"], ["DELETE /api/drafts/draft_1"]]);
});

test("a reply that cannot be made is said where it was asked for, and nothing is left listening", async () => {
	const failed = openReplyWhenMade(
		() => Promise.reject(new Error("Try later")),
		() => assert.fail("nothing to open"),
	);
	await assert.rejects(failed, /Try later/);
});

test("the draft of a reply that is not wanted goes only as it was made: words another tab put in it stay", async () => {
	const made = pressReply([]);
	composerAsked();
	draftSeen("draft_9", "0123456789abcdef");
	await made("draft_9");
	assert.deepEqual(requests, ["DELETE /api/drafts/draft_9?expected=0123456789abcdef"]);
});

test("the draft of a reply that was opened from Drafts before its answer came stays, with what was written in it", async () => {
	const opened = [];
	const made = pressReply(opened);
	composerAsked("draft_chosen");
	draftSeen("draft_chosen", "0123456789abcdef");
	await made("draft_chosen");
	assert.deepEqual([opened, requests], [[], []]);
});
