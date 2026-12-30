import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { root } from "./support/modules-bundle.mjs";

/** What is kept of a message whose composer closed before its draft held it. */
const outDir = makeBundleDirectory("kite-closed-message-");
after(() => rmSync(outDir, { recursive: true, force: true }));
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://mail.example.com/" });
for (const key of ["window", "document", "localStorage", "Event"])
	globalThis[key] = key === "window" ? dom.window : dom.window[key];

await build({
	stdin: {
		contents: [
			`export * from "./src/components/compose/closed-message-store.ts";`,
			`export { closedMessageOf } from "./src/components/compose/closed-message-utils.ts";`,
			`export { withoutTextOnlyMarks, asItLeaves } from "./src/lib/email/text-only-mark-utils.ts";`,
		].join("\n"),
		resolveDir: root,
		sourcefile: "closed-message-entry.js",
	},
	absWorkingDir: root,
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
	sourcemap: "inline",
});
const store = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const snapshot = (html, aiAssisted = false) => ({
	payload: { from: "me@example.com", to: "sam@example.org", subject: "Plan", html, text: html, aiAssisted },
	attachments: [],
	storeAttachments: true,
});
const kept = (html, closedAt, draftId = "draft_1", aiAssisted = false) =>
	store.closedMessageOf(snapshot(html, aiAssisted), draftId, {
		account: null,
		attachments: [],
		agent: null,
		scheduledAt: null,
		closedAt,
	});
const words = () => store.closedMessages().map((message) => message.draft.htmlBody);

test("of one draft the words of the composer that closed last stay, whichever save failed last", (t) => {
	t.after(() => store.closedMessages().forEach((message) => store.dropClosedMessage(message.key)));
	store.keepClosedMessage(kept("newer", 20));
	store.keepClosedMessage(kept("older", 10));
	assert.deepEqual(words(), ["newer"]);
	store.keepClosedMessage(kept("newest", 30));
	assert.deepEqual(words(), ["newest"]);
	// Messages that never had a draft are each their own.
	store.keepClosedMessage(kept("one", 5, null));
	store.keepClosedMessage(kept("two", 4, null));
	assert.deepEqual(words(), ["newest", "one", "two"]);
});

test("a kept message remembers that Write with Kite wrote part of it", () => {
	assert.equal(kept("by hand", 1).aiAssisted, false);
	assert.equal(kept("with help", 1, "draft_1", true).aiAssisted, true);
});

test("only Kite's own mark is taken out of mail that leaves", () => {
	const html = '<div data-kite-text-only="reply-m1" data-kite-text-only-as="ab12" style="x">data-kite-text-only</div>';
	assert.equal(store.withoutTextOnlyMarks(html), '<div style="x">data-kite-text-only</div>');
	assert.equal(store.withoutTextOnlyMarks("<p>plain</p>"), "<p>plain</p>");
	const clean = '<div style="x">data-kite-text-only</div>';
	assert.deepEqual(store.asItLeaves({ html, sentHtml: html }), { sentHtml: clean, row: { htmlBody: clean } });
	const plain = "<p>plain</p>";
	assert.deepEqual(store.asItLeaves({ html: plain, sentHtml: plain }), { sentHtml: plain, row: {} });
	assert.deepEqual(store.asItLeaves({}), { sentHtml: undefined, row: {} });
});
