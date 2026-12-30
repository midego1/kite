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
const kept = (html, draftId = "draft_1", aiAssisted = false, saving = false) => ({
	...store.closedMessageOf(snapshot(html, aiAssisted), draftId, {
		account: null,
		attachments: [],
		agent: null,
		scheduledAt: null,
	}),
	saving,
});
const words = () => store.closedMessages().map((message) => message.draft.htmlBody);
const empty = () => store.closedMessages().forEach((message) => store.dropClosedMessage(message.key));

test("a kept message is never put in place of another of the same draft, and the newest one is opened", (t) => {
	t.after(empty);
	store.keepClosedMessage(kept("first"));
	store.keepClosedMessage(kept("second"));
	store.keepClosedMessage(kept("never saved", null));
	assert.deepEqual(words(), ["first", "second", "never saved"]);
	assert.equal(store.closedMessageFor("draft_1").draft.htmlBody, "second");
	assert.equal(store.closedMessageFor(null), null);
	store.dropClosedMessage(store.closedMessageFor("draft_1").key);
	assert.equal(store.closedMessageFor("draft_1").draft.htmlBody, "first");
});

test("what a composer took meanwhile is not brought back by a later change", (t) => {
	t.after(empty);
	const message = kept("words", "draft_1", false, true);
	store.keepClosedMessage(message);
	store.dropClosedMessage(message.key);
	store.updateClosedMessage(message.key, { saving: false });
	assert.deepEqual(words(), []);
});

test("leaving asks while anything is kept, and only then", (t) => {
	t.after(empty);
	const asked = () => {
		const event = new dom.window.Event("beforeunload", { cancelable: true });
		window.dispatchEvent(event);
		return event.defaultPrevented;
	};
	assert.equal(asked(), false);
	const message = kept("words", "draft_1", false, true);
	store.keepClosedMessage(message);
	assert.equal(asked(), true, "during the closing save too");
	store.updateClosedMessage(message.key, { saving: false });
	assert.equal(asked(), true);
	store.dropClosedMessage(message.key);
	assert.equal(asked(), false);
});

test("a kept message remembers that Write with Kite wrote part of it", () => {
	assert.equal(kept("by hand").aiAssisted, false);
	assert.equal(kept("with help", "draft_1", true).aiAssisted, true);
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
