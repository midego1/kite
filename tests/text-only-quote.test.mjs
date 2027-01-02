import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { root } from "./support/modules-bundle.mjs";

/**
 * A reply or a forward of a mail whose HTML could not be read: the quote holds the text alone, the composer says so, and
 * Try again puts the formatting back beside what was typed. The composer's real code in a DOM; the server is a stand-in.
 */
const outDir = makeBundleDirectory("kite-text-only-quote-");
after(() => rmSync(outDir, { recursive: true, force: true }));
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://mail.example.com/" });
for (const key of ["document", "HTMLElement", "Element", "Node", "Event", "localStorage", "DOMParser"])
	globalThis[key] = dom.window[key];
globalThis.window = dom.window;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// Without a source map: it bundles a wide part of the composer, whose gated files have tests of their own (see
// `bundleModules`).
await build({
	stdin: {
		contents: `
			export { createForwardDraft, createReplyDraft } from "./src/components/message-actions/utils.ts";
			export { useTextOnlyQuote } from "./src/components/compose/use-text-only-quote.ts";
			export {
				isTextOnlyQuoteChanged,
				noteTextOnlyQuoteAsMade,
				readTextOnlyQuote,
				withoutTextOnlyMark,
			} from "./src/components/compose/text-only-quote-utils.ts";
			export { ComposeLastingNotices } from "./src/components/compose/compose-toast.tsx";
			export { joinQuotedHtml, splitStoredDraftHtml } from "./src/components/compose/rich-text-utils.ts";
			export { composeTitle } from "./src/components/compose/compose-header.tsx";
			export { keptConversation } from "./src/components/messages/reader-thread-copy-utils.ts";
		`,
		resolveDir: root,
		sourcefile: "text-only-quote-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	absWorkingDir: root,
	platform: "node",
	format: "esm",
	jsx: "automatic",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "next/navigation": "next/navigation.js", "next/link": "next/link.js", "next/dynamic": "next/dynamic.js" },
	logLevel: "silent",
});
const composer = await import(pathToFileURL(join(outDir, "entry.mjs")).href);
const { createElement, act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: toast } = await import("react-hot-toast");

const MESSAGE = {
	id: "msg_1",
	fromAddr: "Sam <sam@example.net>",
	toAddr: "owner@example.com",
	subject: "The plan",
	createdAt: "2026-03-02T08:00:00.000Z",
	direction: "inbound",
};
const TEXT = "Dear Sam, the plan follows.";
const HTML = '<p>Dear <b>Sam</b>, the plan follows.</p><img src="cid:plan@x">';
const whole = () => Response.json({ message: { ...MESSAGE, textBody: TEXT, htmlBody: HTML } });
const textOnly = (why) => () =>
	Response.json({ message: { ...MESSAGE, textBody: TEXT, htmlBody: null, htmlBodyMissing: why } });
const offline = () => Promise.reject(new TypeError("Failed to fetch"));

/** Answers the reader's message address with `state.answer`, and keeps the drafts that are made. */
function server(t) {
	const state = { answer: whole, asked: 0, drafts: [], said: [] };
	t.mock.method(globalThis, "fetch", async (url, init) => {
		if (String(url).startsWith("/api/drafts")) {
			state.drafts.push(JSON.parse(init.body));
			return Response.json({ draft: { id: "draft_1" } });
		}
		assert.equal(String(url), "/api/messages/msg_1");
		state.asked += 1;
		return state.answer(init);
	});
	t.mock.method(toast, "error", (message) => void state.said.push(message));
	return state;
}

const make = {
	reply: (message, bodies) =>
		composer.createReplyDraft({
			original: message,
			mailboxId: "mbx",
			senderAddress: MESSAGE.fromAddr,
			recipients: { to: ["sam@example.net"], cc: [] },
			subject: "Re: The plan",
			sentAt: MESSAGE.createdAt,
			threading: {},
			...bodies,
		}),
	forward: (message, bodies) => composer.createForwardDraft({ mailboxId: "mbx", message, ...bodies }),
};
const held = { bodyText: TEXT, bodyHtml: null };
const draftHtml = (state) => state.drafts.at(-1).html;
const quoteOf = (html) => composer.splitStoredDraftHtml(html, null).quoted;

for (const kind of ["reply", "forward"]) {
	test(`a ${kind} from a reader that holds only the text asks once more, and is whole when the storage is back`, async (t) => {
		const state = server(t);
		await make[kind]({ ...MESSAGE, htmlBodyMissing: "unavailable" }, held);
		assert.equal(state.asked, 1);
		assert.match(draftHtml(state), /<b>Sam<\/b>/);
		assert.equal(composer.readTextOnlyQuote(quoteOf(draftHtml(state))), null);
		assert.deepEqual(state.said, []);
	});

	for (const [name, answer] of [
		["does not hand it over", textOnly("unavailable")],
		["is behind a server that does not answer", offline],
		["makes the server fail", () => Response.json({ error: "No" }, { status: 503 })],
	])
		test(`a ${kind} while the storage ${name} says in the draft that its quote is text only`, async (t) => {
			const state = server(t);
			state.answer = answer;
			await make[kind]({ ...MESSAGE, htmlBodyMissing: "unavailable" }, held);
			assert.match(draftHtml(state), /the plan follows/);
			// The mark is still there after the draft was closed, opened, saved and opened again.
			const opened = composer.splitStoredDraftHtml(draftHtml(state), null);
			const again = composer.splitStoredDraftHtml(composer.joinQuotedHtml("<p>Mine</p>", opened.quoted), null);
			assert.match(again.body, /Mine/);
			assert.deepEqual(composer.readTextOnlyQuote(again.quoted), { kind, messageId: "msg_1" });
			assert.doesNotMatch(composer.withoutTextOnlyMark(again.quoted), /text-only|msg_1/);
		});

	test(`a ${kind} of a mail whose HTML is gone says so once, and offers nothing`, async (t) => {
		const state = server(t);
		await make[kind]({ ...MESSAGE, htmlBodyMissing: "gone" }, held);
		assert.equal(state.asked, 0);
		assert.equal(composer.readTextOnlyQuote(quoteOf(draftHtml(state))), null);
		assert.match(state.said.join(), /no longer stored/);
	});

	test(`a ${kind} of a whole mail, or of one that never had HTML, asks nothing and is as before`, async (t) => {
		const state = server(t);
		await make[kind](MESSAGE, { bodyText: TEXT, bodyHtml: HTML });
		assert.match(draftHtml(state), /<b>Sam<\/b>/);
		await make[kind](MESSAGE, held);
		assert.match(draftHtml(state), /the plan follows/);
		assert.doesNotMatch(JSON.stringify(state.drafts), /text-only/);
		assert.deepEqual([state.asked, state.said], [0, []]);
	});
}

test("a quoted mail cannot bring the mark itself", async (t) => {
	const state = server(t);
	const forged = '<div data-kite-text-only="reply-msg_other">Hi</div>';
	await make.reply(MESSAGE, { bodyText: "Hi", bodyHtml: forged });
	assert.equal(composer.readTextOnlyQuote(quoteOf(draftHtml(state))), null);
});

/** The composer's notice over a stored quote. */
async function notice(t, kind) {
	const state = server(t);
	state.answer = textOnly("unavailable");
	await make[kind]({ ...MESSAGE, htmlBodyMissing: "unavailable" }, held);
	const stored = quoteOf(draftHtml(state));
	const reactRoot = createRoot(document.createElement("div"));
	t.after(() => act(async () => reactRoot.unmount()));
	const now = {};
	function Harness() {
		const [quotedHtml, setQuotedHtml] = useState(stored);
		const [removed, setRemoved] = useState(false);
		Object.assign(now, { quotedHtml, setQuotedHtml, setRemoved });
		now.quote = composer.useTextOnlyQuote({
			quotedHtml,
			setQuotedHtml,
			withoutRemovedFiles: (html) => (removed ? html.replace(/<img[^>]*>/, "") : html),
		});
		return null;
	}
	await act(async () => reactRoot.render(createElement(Harness)));
	const retry = () => act(async () => now.quote.notice.retry());
	return { state, now, retry, stored };
}

for (const kind of ["reply", "forward"])
	test(`Try again on a ${kind} leaves everything while the storage is away, then puts the formatting in the quote`, async (t) => {
		const { state, now, retry, stored } = await notice(t, kind);
		assert.match(now.quote.notice.message, /only the text of the original message is quoted/);
		await retry();
		assert.equal(now.quotedHtml, stored);
		assert.match(now.quote.notice.message, /only the text/);
		state.answer = whole;
		await retry();
		assert.match(now.quotedHtml, /<b>Sam<\/b>/);
		assert.match(now.quotedHtml, kind === "reply" ? /wrote:/ : /Forwarded message/);
		assert.equal(now.quote.notice, null);
		// A forward names the pictures it brought along; a reply has none.
		assert.equal(/cid:plan@x/.test(now.quotedHtml), kind === "forward");
	});

test("Try again when the HTML turns out to be gone keeps the text and stops asking", async (t) => {
	const { state, now, retry } = await notice(t, "reply");
	state.answer = textOnly("gone");
	await retry();
	assert.equal(now.quote.notice, null);
	assert.match(now.quotedHtml, /the plan follows/);
	assert.match(state.said.join(), /no longer stored/);
});

test("a picture whose file is removed while Try again waits does not come back with the quote", async (t) => {
	const { state, now } = await notice(t, "forward");
	let answer;
	state.answer = () => new Promise((resolve) => (answer = resolve));
	await act(async () => void now.quote.notice.retry());
	await act(async () => now.setRemoved(true));
	await act(async () => answer(whole()));
	assert.match(now.quotedHtml, /<b>Sam<\/b>/);
	assert.doesNotMatch(now.quotedHtml, /cid:plan@x/);
});

test("an answer that comes after the quote was sent or replaced changes nothing", async (t) => {
	const { state, now } = await notice(t, "reply");
	let answer;
	state.answer = () => new Promise((resolve) => (answer = resolve));
	await act(async () => void now.quote.notice.retry());
	await act(async () => now.setQuotedHtml(null));
	await act(async () => answer(whole()));
	assert.equal(now.quotedHtml, null);
});

for (const kind of ["reply", "forward"])
	test(`a ${kind} whose quote another mail app changed keeps it, and says so until dismissed`, async (t) => {
		const { now, stored } = await notice(t, kind);
		const changed = stored.replace("the plan follows.", "the plan follows.<br>Yes, on Monday.");
		assert.notEqual(changed, stored);
		await act(async () => now.setQuotedHtml(changed));
		assert.match(now.quote.notice.message, /quoted text was changed/);
		assert.equal(now.quote.notice.retry, undefined);
		await act(async () => now.quote.notice.dismiss());
		assert.equal(now.quote.notice, null);
		assert.match(now.quotedHtml, /Yes, on Monday\./);
		assert.doesNotMatch(now.quotedHtml, /text-only/);
	});

test("a quote changed while Try again waits is not replaced", async (t) => {
	const { state, now, stored } = await notice(t, "reply");
	let answer;
	state.answer = () => new Promise((resolve) => (answer = resolve));
	await act(async () => void now.quote.notice.retry());
	const changed = stored.replace("</blockquote>", "<div>And a note</div></blockquote>");
	await act(async () => now.setQuotedHtml(changed));
	await act(async () => answer(whole()));
	assert.equal(now.quotedHtml, changed);
});

test("saving a draft, another layout of its HTML and writing directions do not count as a change", async (t) => {
	const state = server(t);
	state.answer = textOnly("unavailable");
	const bodyText = "שלום Sam,\n\n  the plan  follows & <more>.";
	await make.reply({ ...MESSAGE, htmlBodyMissing: "unavailable" }, { bodyText, bodyHtml: null });
	const opened = quoteOf(draftHtml(state));
	const saved = quoteOf(composer.joinQuotedHtml("<p>Mine</p>", opened));
	const elsewhere = saved.replaceAll("<br>", "<br/>\n\t").replace("<blockquote", '<blockquote dir="rtl" class="x>y"');
	for (const quote of [opened, saved, quoteOf(composer.joinQuotedHtml("", elsewhere))])
		assert.equal(composer.isTextOnlyQuoteChanged(quote), false, quote);
	// A word cut in two or two made one is a change, not another layout.
	for (const words of ["th e plan", "theplan"])
		assert.equal(composer.isTextOnlyQuoteChanged(opened.replace("the plan", words)), true, words);
	// A draft made before the quote noted how it looked: as before, it is replaced.
	const older = opened.replace(/ data-kite-text-only-as="\w+"/, "").replace("follows", "changed");
	assert.equal(composer.isTextOnlyQuoteChanged(older), false);
});

test("a storage that never answers counts as away after ten seconds, and a late answer changes nothing", async (t) => {
	const state = server(t);
	let late;
	state.answer = (init) =>
		new Promise((resolve, reject) => {
			late = () => resolve(whole());
			init?.signal?.addEventListener("abort", () => reject(init.signal.reason));
		});
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const made = make.reply({ ...MESSAGE, htmlBodyMissing: "unavailable" }, held);
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	await settle();
	t.mock.timers.tick(9_999);
	await settle();
	assert.equal(state.drafts.length, 0);
	t.mock.timers.tick(1);
	for (let turn = 0; turn < 20 && !state.drafts.length; turn += 1) await settle();
	assert.equal(state.drafts.length, 1, "the reply is made with the text alone");
	assert.deepEqual(composer.readTextOnlyQuote(quoteOf(draftHtml(state))), { kind: "reply", messageId: "msg_1" });
	await made;
	late();
	await settle();
	assert.equal(state.drafts.length, 1);
});

test("a Try again that fails is seen to be under way and to have failed, each time", async (t) => {
	const container = document.createElement("div");
	const reactRoot = createRoot(container);
	t.after(() => act(async () => reactRoot.unmount()));
	let answer;
	const notices = [{ message: "Only text.", retry: () => new Promise((resolve) => (answer = resolve)) }];
	await act(async () =>
		reactRoot.render(createElement(composer.ComposeLastingNotices, { notices, onAction: () => {} })),
	);
	const alert = () => container.querySelector('[role="alert"]').textContent;
	const button = () => container.querySelector("button");
	const seen = [alert()];
	for (let turn = 0; turn < 2; turn += 1) {
		await act(async () => button().click());
		assert.equal(button().textContent, "Trying…");
		assert.equal(button().disabled, true);
		await act(async () => answer(false));
		assert.equal(button().disabled, false);
		seen.push(alert());
	}
	assert.deepEqual(seen, [
		"Only text.Try again",
		"Only text. Tried again, without success.Try again",
		"Only text. Tried again 2 times, without success.Try again",
	]);
});

test("a composer that could not save says so in its title, also in a reply and a forward", () => {
	const title = (state) =>
		composer.composeTitle({
			loadingDraft: false,
			loadFailed: false,
			threading: null,
			subject: "",
			draftId: "d",
			...state,
		});
	const reply = { threading: { inReplyTo: "<a@example.net>" } };
	const forward = { subject: "Fwd: The plan" };
	assert.deepEqual([title({ ...reply, unsaved: false }), title({ ...forward, unsaved: false })], ["Reply", "Forward"]);
	for (const kind of [reply, forward, {}]) assert.equal(title({ ...kind, unsaved: true }), "Could not save the draft");
	assert.equal(title({ ...reply, unsaved: true, minimized: true }), "Not saved");
});

test("a link or picture put into the quote, or pointed elsewhere, counts as a change", async (t) => {
	const state = server(t);
	state.answer = textOnly("unavailable");
	await make.reply({ ...MESSAGE, htmlBodyMissing: "unavailable" }, { bodyText: "See the plan.", bodyHtml: null });
	const opened = quoteOf(draftHtml(state));
	const linked = opened.replace("the plan", 'the <a href="https://one.example/?a=1&amp;b=2">plan</a>');
	assert.notEqual(linked, opened, "the words the link goes around are in the quote");
	assert.equal(composer.isTextOnlyQuoteChanged(linked), true);
	assert.equal(composer.isTextOnlyQuoteChanged(opened.replace("the plan", 'the <img src="cid:p@x">plan')), true);

	// As made with that link: the same address written another way is the same, another address is not.
	const { noteTextOnlyQuoteAsMade } = composer;
	const unmarked = linked.replace(/ data-kite-text-only-as="\w+"/, "");
	const made = noteTextOnlyQuoteAsMade(unmarked, unmarked);
	assert.equal(composer.isTextOnlyQuoteChanged(made), false);
	assert.equal(composer.isTextOnlyQuoteChanged(made.replace("&amp;b=2", "&b=2")), false);
	assert.equal(composer.isTextOnlyQuoteChanged(made.replace("one.example", "two.example")), true);
});
