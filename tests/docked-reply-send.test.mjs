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
 * A reply docked in the reader outlives that reader while it is being sent. The order of events: the message is left
 * before or after the click on Send, the send is refused (403) or its answer is lost before or after the message is
 * opened again, another message is opened, an undo time is set, the reply is docked again. Everything here is the real
 * thing (the compose context, the docking, the notices, `postSend`) except the form, which does for Send what
 * compose-form.tsx does.
 */
const outDir = makeBundleDirectory("kite-docked-send-");
after(() => rmSync(outDir, { recursive: true, force: true }));
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://mail.example.com/" });
for (const key of ["window", "document", "HTMLElement", "Element", "Node", "Event", "CustomEvent", "FormData"])
	globalThis[key] = key === "window" ? dom.window : dom.window[key];
globalThis.localStorage = dom.window.localStorage;
globalThis.requestAnimationFrame = (run) => setTimeout(run);
globalThis.ResizeObserver = class {
	observe() {}
};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const FORM = `
	import { useRef, useState } from "react";
	import { closedMessageFor, dropClosedMessage } from "./closed-message-store";
	import { closedMessageOf } from "./closed-message-utils";
	import { useInlineSendLifecycle } from "./use-inline-send-lifecycle";
	import { useSendingMessage } from "./use-sending-message";
	import { postSend } from "./utils";

	export function LazyComposeForm({ mode, draftIdToLoad, inline, closedMessage }) {
		const [words, setWords] = useState(() => {
			const kept = closedMessage ?? closedMessageFor(draftIdToLoad);
			if (kept) queueMicrotask(() => dropClosedMessage(kept.key));
			return kept?.draft.subject ?? "As stored";
		});
		const [sending, setSending] = useState(false);
		const [undoOffered, setUndoOffered] = useState(false);
		const [toast, setToast] = useState(null);
		const formRef = useRef(null);
		const sendingRef = useRef(null);
		const { beginSending, doubt } = useSendingMessage(inline?.shown);
		const { sentInline, setSentInline, sentDraftIdRef } = useInlineSendLifecycle(inline, formRef, {
			sending,
			pendingUndo: undoOffered,
			toast: !!toast,
		});
		async function send(scheduledAt = null) {
			const describe = (snapshot, id) =>
				closedMessageOf(snapshot, id, { account: null, attachments: [], agent: null, scheduledAt });
			const snapshot = { payload: { subject: words, html: "" }, attachments: [] };
			const message = (sendingRef.current = beginSending(snapshot, describe, draftIdToLoad));
			setSending(true);
			setSentInline(true);
			sentDraftIdRef.current = draftIdToLoad;
			setWords("");
			const { ok, data, reason } = await postSend(new FormData());
			setSending(false);
			if (!ok) {
				setSentInline(false);
				if (!message.refused(reason, draftIdToLoad)) return;
				setWords(words);
				if (reason) setToast(reason);
				return;
			}
			message.over();
			if (data.undoUntil) setUndoOffered(true);
		}
		globalThis.form = {
			mode, words, toast, sentInline,
			writtenAfterSend: (subject) =>
				sendingRef.current.goneOn({ payload: { subject, html: "" }, attachments: [] }),
			doubt: doubt?.message ?? null,
			dismissDoubt: doubt?.dismiss,
			type: setWords,
			send,
			undo() {
				setUndoOffered(false);
				setWords("Undone");
				setSentInline(false);
				inline.undone("draft_2");
			},
		};
		return <form ref={formRef} tabIndex={-1}><div contentEditable="true" /></form>;
	}`;

await build({
	stdin: {
		contents: `
			export { ComposeProvider, useCompose } from "./src/components/compose/compose-context.tsx";
			export { InlineComposerPortal, InlineReplyComposer } from "./src/components/compose/inline-reply-composer.tsx";
			export { LazyComposeForm } from "./src/components/compose/compose-form-lazy.tsx";
			export { ClosedMessageHost } from "./src/components/compose/closed-message-host.tsx";
			export { closedMessages, dropClosedMessage } from "./src/components/compose/closed-message-store.ts";`,
		resolveDir: root,
		sourcefile: "docked-send-entry.js",
	},
	absWorkingDir: root,
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	sourcemap: "inline",
	platform: "browser",
	format: "esm",
	jsx: "automatic",
	external: ["react", "react/*", "react-dom", "react-dom/*"],
	alias: { "@": join(root, "src") },
	logLevel: "silent",
	plugins: [
		{
			name: "form",
			setup(setup) {
				setup.onLoad({ filter: /compose-form-lazy\.tsx$/ }, () => ({
					contents: FORM,
					loader: "jsx",
					resolveDir: join(root, "src/components/compose"),
				}));
			},
		},
	],
});
const { createElement: h, Fragment, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const kite = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const ANSWERS = {
	refused: () => Response.json({ error: "Sending is off" }, { status: 403 }),
	lost: () => Promise.reject(new TypeError("Failed to fetch")),
	"timed out": () => Response.json({ error: "Request timeout" }, { status: 408 }),
	unreadable: () => new Response("<html>Bad gateway</html>", { status: 502 }),
	failed: () => Response.json({ error: "Network connection lost", notSent: false }, { status: 500 }),
	"not sent": () => Response.json({ error: "Sending is not set up", notSent: true }, { status: 500 }),
	held: () => Response.json({ messageId: "m1", undoUntil: "2099-01-01T00:00:00Z" }),
	sent: () => Response.json({ messageId: "m1" }),
};
const WAITING = "“LAST” has not been sent yet.";
const SAID = {
	refused: "“LAST” was not sent (Sending is off). Open it again to send it.",
	"not sent": "“LAST” was not sent (Sending is not set up). Open it again to send it.",
	lost: "It is not known whether “LAST” was sent. Look in Sent before you send it again.",
};
SAID.unreadable = SAID.lost;
SAID["timed out"] = SAID.lost;
SAID.failed = SAID.lost;

/** The page with message `one` open and a reply docked under it, in which `LAST` was just typed. */
async function docked(t) {
	const answers = [];
	const fetchBefore = globalThis.fetch;
	globalThis.fetch = () => new Promise((resolve) => answers.push(resolve));
	const reactRoot = createRoot(document.body.appendChild(document.createElement("div")));
	let compose;
	function Page({ reading }) {
		compose = kite.useCompose();
		const popup = compose.open && compose.placement === "popup";
		return h(
			Fragment,
			null,
			reading && h(kite.InlineReplyComposer, { key: reading, messageId: reading, collapsed: h("i") }),
			popup
				? h(kite.LazyComposeForm, {
						key: compose.closedMessage?.key ?? compose.draftId,
						mode: "popup",
						draftIdToLoad: compose.draftId,
						closedMessage: compose.closedMessage,
					})
				: h(kite.InlineComposerPortal),
			h(kite.ClosedMessageHost),
		);
	}
	const read = (reading) => act(async () => reactRoot.render(h(kite.ComposeProvider, null, h(Page, { reading }))));
	t.after(async () => {
		await act(async () => reactRoot.unmount());
		for (const { key } of kite.closedMessages()) kite.dropClosedMessage(key);
		globalThis.fetch = fetchBefore;
	});
	const page = {
		read,
		compose: () => compose,
		answers,
		notices: () =>
			[...document.querySelectorAll("[data-kept-notice]")].map(
				(notice) => notice.querySelector("span")?.textContent ?? notice.textContent,
			),
		send: (...given) => act(async () => void globalThis.form.send(...given)),
		answer: (kind) =>
			act(async () => {
				answers.shift()(ANSWERS[kind]());
				await new Promise((resolve) => setTimeout(resolve, 5));
			}),
		press: (name) =>
			act(async () => {
				[...document.querySelectorAll("[data-kept-notice] button")]
					.find(({ textContent }) => textContent === name)
					.click();
				await new Promise((resolve) => setTimeout(resolve, 5));
			}),
	};
	await read("one");
	await act(async () => compose.openDraftComposer("draft_1", { inlineFor: "one", source: "one" }));
	await act(async () => globalThis.form.type("LAST"));
	return page;
}

for (const kind of ["refused", "lost", "timed out", "unreadable", "failed", "not sent"]) {
	for (const [where, next] of [
		["the list", null],
		["another message", "two"],
	]) {
		test(`left for ${where} after Send, then ${kind}: said while under way and after, and Open again has the last words`, async (t) => {
			const page = await docked(t);
			await page.send();
			assert.deepEqual(page.notices(), [], "its reader shows it");
			await page.read(next);
			assert.deepEqual(page.notices(), [WAITING]);
			await page.answer(kind);
			assert.deepEqual(page.notices(), [SAID[kind]]);
			assert.equal(page.compose().open, false, "the reply itself is closed");
			await page.press("Open again");
			assert.equal(globalThis.form.mode, "popup");
			assert.equal(globalThis.form.words, "LAST");
			assert.deepEqual(page.notices(), []);
		});
	}

	test(`back at the message before it is ${kind}: the reply has it back and says it there`, async (t) => {
		const page = await docked(t);
		await page.send();
		await page.read("two");
		await page.read("one");
		assert.deepEqual(page.notices(), [], "attended again");
		await page.answer(kind);
		assert.deepEqual(page.notices(), []);
		assert.equal(globalThis.form.words, "LAST");
		assert.equal(globalThis.form.sentInline, false);
		const known = kind === "refused" || kind === "not sent";
		assert.equal(!!globalThis.form.toast, known);
		assert.equal(
			globalThis.form.doubt,
			known ? null : "It is not known whether this message was sent. Look in Sent before you send it again.",
		);
	});
}

test("back at the message after it was refused: the reply docks again with the last words, and the notice goes", async (t) => {
	const page = await docked(t);
	await page.send();
	await page.read(null);
	await page.answer("refused");
	await page.read("one");
	assert.deepEqual(page.notices(), [SAID.refused]);
	const { draftId, messageId, source } = page.compose().collapsed;
	assert.deepEqual([draftId, messageId, source], ["draft_1", "one", "one"], "the reply box offers it");
	await act(async () => page.compose().openDraftComposer(draftId, { inlineFor: "one", source }));
	assert.equal(globalThis.form.mode, "inline");
	assert.equal(globalThis.form.words, "LAST");
	assert.deepEqual(page.notices(), []);
});

test("left and opened again more than once, it is said only while nobody sees the reply", async (t) => {
	const page = await docked(t);
	await page.send();
	for (let times = 0; times < 2; times += 1) {
		await page.read(null);
		assert.deepEqual(page.notices(), [WAITING]);
		await page.read("one");
		assert.deepEqual(page.notices(), []);
	}
	await page.read("two");
	await page.answer("refused");
	assert.deepEqual(page.notices(), [SAID.refused]);
});

test("left before Send, the reply closes with its draft kept, and nothing is said", async (t) => {
	const page = await docked(t);
	await page.read("two");
	assert.equal(page.compose().open, false);
	assert.equal(page.compose().collapsed.draftId, "draft_1");
	assert.deepEqual(page.notices(), []);
	assert.equal(page.answers.length, 0);
});

test("refused with a time to send set: that time is kept too", async (t) => {
	const page = await docked(t);
	const time = new Date("2099-01-01T09:00:00Z");
	await page.send(time);
	await page.read(null);
	await page.answer("refused");
	assert.deepEqual(page.notices(), [SAID.refused]);
	assert.equal(kite.closedMessages()[0].scheduledAt, time);
});

test("accepted with an undo time after the message was left: nothing is said, and Undo gives the reply back", async (t) => {
	const page = await docked(t);
	await page.send();
	await page.read(null);
	await page.answer("held");
	assert.deepEqual(page.notices(), []);
	assert.equal(page.compose().placement, "inline", "it waits behind its bar");
	await act(async () => globalThis.form.undo());
	assert.equal(page.compose().placement, "popup");
	assert.equal(page.compose().draftId, "draft_2");
});

test("accepted after the message was left: the notice goes, and nothing is offered again", async (t) => {
	const page = await docked(t);
	await page.send();
	await page.read(null);
	await page.answer("sent");
	assert.deepEqual(page.notices(), []);
	assert.equal(page.compose().open, false);
	assert.equal(page.compose().collapsed, null);
});

for (const [what, sent, now] of [
	["there to here", "See you there", "See you here"],
	["15:30 to 5:30", "Meeting on 15:30", "Meeting on 5:30"],
	["words only taken away", "Meeting on 15:30", "Meeting"],
	["one space more", "LAST", "LAST "],
])
	test(`a reply changed after Send, ${what}, and accepted after its message was left`, async (t) => {
		const page = await docked(t);
		await act(async () => globalThis.form.type(sent));
		await page.send();
		globalThis.form.writtenAfterSend(now);
		await page.read(null);
		await page.answer("sent");
		const note = `What you changed in “${now}” after you clicked Send was not sent. It is kept on this page only.`;
		assert.deepEqual(page.notices(), now.trim() === sent ? [] : [note]);
	});

test("on a narrow screen the notice waits under a reply that is on screen, not for one that is out of sight", async (t) => {
	const page = await docked(t);
	await page.send();
	await page.read("two");
	assert.equal(document.querySelector("[data-kept-notice]").hasAttribute("data-under-reply"), false);
});

test("the doubt goes when it is dismissed, and with the next Send", async (t) => {
	const page = await docked(t);
	await page.send();
	await page.answer("lost");
	assert.ok(globalThis.form.doubt);
	await page.send();
	assert.equal(globalThis.form.doubt, null);
	await page.answer("unreadable");
	assert.ok(globalThis.form.doubt);
	await act(async () => globalThis.form.dismissDoubt());
	assert.equal(globalThis.form.doubt, null);
});

test("right to left, the subject and the reason each keep their own direction inside the marks", async (t) => {
	document.documentElement.dir = "rtl";
	t.after(() => document.documentElement.removeAttribute("dir"));
	const page = await docked(t);
	await page.send();
	await page.read(null);
	assert.deepEqual(page.notices(), ["“\u2068LAST\u2069” has not been sent yet."]);
	await page.answer("refused");
	assert.deepEqual(page.notices(), [
		"“\u2068LAST\u2069” was not sent (\u2068Sending is off\u2069). Open it again to send it.",
	]);
});

for (const kind of ["refused", "lost"]) {
	test(`${kind} with the reply on screen: the focus is back in its text`, async (t) => {
		const page = await docked(t);
		await page.send();
		assert.equal(document.activeElement, document.body);
		await page.answer(kind);
		assert.equal(document.activeElement.getAttribute("contenteditable"), "true");
	});

	test(`${kind} while something else is being written: the focus stays there`, async (t) => {
		const page = await docked(t);
		const note = document.body.appendChild(document.createElement("textarea"));
		t.after(() => note.remove());
		await page.send();
		note.focus();
		await page.answer(kind);
		assert.equal(document.activeElement, note);
	});

	test(`${kind} with its message left: the reply out of sight takes no focus`, async (t) => {
		const page = await docked(t);
		await page.send();
		await page.read("two");
		await page.answer(kind);
		assert.equal(document.activeElement, document.body);
	});
}
