import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

// The composer slot a send holds (use-send-holds.ts): given back however the send ends, and a composer asked for
// meanwhile opens only when the send is accepted, which is all its notice promises.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = makeBundleDirectory("kite-send-holds-");
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `export { useSendHolds } from "./src/components/compose/use-send-holds.ts";
			export { releasingHold } from "./src/components/compose/use-send-holds-utils.ts";
			export { ComposeProvider, useCompose } from "./src/components/compose/compose-context.tsx";
			export { openReplyWhenMade } from "./src/components/compose/late-reply.ts";
			export { draftSeen } from "./src/components/compose/draft-versions.ts";
			export { settleTabAccount } from "./src/lib/auth/tab-account.ts";
			export { dropClosedMessage, keepClosedMessage } from "./src/components/compose/closed-message-store.ts";`,
		resolveDir: root,
		sourcefile: "send-holds-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	sourcemap: "inline",
	platform: "node",
	format: "esm",
	target: "node22",
	jsx: "automatic",
	packages: "external",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
	plugins: [
		{
			name: "recorded-toasts",
			setup(setup) {
				setup.onResolve({ filter: /^react-hot-toast$/ }, () => ({ path: "toast", namespace: "stub" }));
				setup.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
					contents: "export default (message) => { globalThis.__toasts.push(message); };",
				}));
			},
		},
	],
});
const kite = await import(pathToFileURL(join(directory, "entry.mjs")).href);
const { useSendHolds, releasingHold } = kite;

const WAITING = "Sending first. The new message opens if the send goes through.";
const NEW_MESSAGE = { draftId: null };

/** Mounts the hook and returns it, with the requests it opened and the notices it showed. */
async function mountHolds(t, component) {
	const dom = new JSDOM("<div id='root'></div><textarea id='note'></textarea>", {
		url: "https://mail.example.com/inbox/m1",
	});
	const previous = new Map();
	for (const [key, value] of Object.entries({
		window: dom.window,
		document: dom.window.document,
		HTMLElement: dom.window.HTMLElement,
		CustomEvent: dom.window.CustomEvent,
		localStorage: dom.window.localStorage,
		IS_REACT_ACT_ENVIRONMENT: true,
		__toasts: [],
	})) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	const opened = [];
	let holds;
	function Probe() {
		holds = useSendHolds((request) => opened.push(request));
		return null;
	}
	const reactRoot = createRoot(dom.window.document.getElementById("root"));
	await act(async () => reactRoot.render(component ?? createElement(Probe)));
	t.after(async () => {
		await act(async () => reactRoot.unmount());
		// A test that signed in does so for itself only.
		kite.settleTabAccount(null);
		dom.window.close();
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete globalThis[key];
		}
	});
	return { ...holds, opened, toasts: globalThis.__toasts, unmount: () => act(async () => reactRoot.unmount()) };
}

test("an unexpected error during a send gives the slot back", async (t) => {
	const { holdForSend, defer, opened } = await mountHolds(t);
	await act(async () => {
		await assert.rejects(
			releasingHold(holdForSend, async (takeHold) => {
				takeHold().draft("draft-1");
				assert.equal(defer(NEW_MESSAGE), true);
				throw new Error("unexpected");
			}),
			/unexpected/,
		);
	});
	assert.equal(defer(NEW_MESSAGE), false);
	assert.equal(defer({ draftId: "draft-1" }), false);
	assert.deepEqual(opened, []);
});

test("an accepted send opens the composer asked for meanwhile and keeps its draft closed", async (t) => {
	const { holdForSend, defer, opened, toasts } = await mountHolds(t);
	await act(async () => {
		await releasingHold(holdForSend, async (takeHold) => {
			const hold = takeHold();
			hold.draft("draft-1");
			assert.equal(defer(NEW_MESSAGE), true);
			hold.done(true);
		});
	});
	assert.deepEqual(toasts, [WAITING]);
	assert.deepEqual(opened, [NEW_MESSAGE]);
	assert.equal(defer({ draftId: "draft-1" }), true);
});

test("a failed or taken back send drops the request, which its notice made conditional", async (t) => {
	const { holdForSend, defer, opened, toasts } = await mountHolds(t);
	await act(async () => {
		await releasingHold(holdForSend, async (takeHold) => {
			const hold = takeHold();
			assert.equal(defer(NEW_MESSAGE), true);
			hold.done(false);
		});
	});
	assert.deepEqual(toasts, [WAITING]);
	assert.deepEqual(opened, []);
	assert.equal(defer(NEW_MESSAGE), false);
});

test("a draft counts as sent from the click on, and stays so unless the send failed", async (t) => {
	const { holdForSend, isSent } = await mountHolds(t);
	for (const [id, answer, sent] of [
		["accepted", [true], true],
		["taken back", [false, true], true],
		["failed", [false], false],
	]) {
		assert.equal(isSent(id), false);
		const hold = holdForSend();
		hold.draft(id);
		assert.equal(isSent(id), true);
		await act(async () => hold.done(...answer));
		assert.equal(isSent(id), sent, id);
	}
});

test("a send that stops before taking the slot leaves it free", async (t) => {
	const { holdForSend, defer } = await mountHolds(t);
	await releasingHold(holdForSend, async () => {});
	assert.equal(defer(NEW_MESSAGE), false);
});

const closed = (key, draftId) => ({ key, account: null, draftId, draft: { id: draftId ?? "" }, saving: false });

/** The provider with "Open again" asked for while a send holds the composer; `meanwhile` happens before the answer. */
async function openAgainDuringSend(t, message, meanwhile) {
	let compose;
	function Probe() {
		compose = kite.useCompose();
		return null;
	}
	await mountHolds(t, createElement(kite.ComposeProvider, null, createElement(Probe)));
	let hold;
	await act(async () => {
		kite.keepClosedMessage(message);
		hold = compose.holdForSend();
		compose.openClosedMessage(message);
	});
	assert.equal(compose.open, false, "it waits for the send");
	await act(async () => {
		meanwhile?.();
		hold.done(true);
	});
	const shown = { open: compose.open, draftId: compose.draftId, closedMessage: compose.closedMessage };
	await act(async () => kite.dropClosedMessage(message.key));
	return shown;
}

test("Open again that waited for a send opens what is still kept", async (t) => {
	const message = closed("kept", "draft-2");
	assert.deepEqual(await openAgainDuringSend(t, message), { open: true, draftId: "draft-2", closedMessage: message });
});

test("Open again that waited opens the stored draft when its words were saved meanwhile", async (t) => {
	const message = closed("saved", "draft-2");
	const shown = await openAgainDuringSend(t, message, () => kite.dropClosedMessage("saved"));
	assert.deepEqual(shown, { open: true, draftId: "draft-2", closedMessage: null });
});

test("Open again that waited opens nothing for a message that never had a draft and is gone", async (t) => {
	const shown = await openAgainDuringSend(t, closed("new", null), () => kite.dropClosedMessage("new"));
	assert.deepEqual(shown, { open: false, draftId: null, closedMessage: null });
});

test("a composer that waited for a send does not turn away a reply asked for after it", async (t) => {
	let compose;
	function Probe() {
		compose = kite.useCompose();
		return null;
	}
	await mountHolds(t, createElement(kite.ComposeProvider, null, createElement(Probe)));
	let hold;
	let made;
	const opened = [];
	await act(async () => {
		hold = compose.holdForSend();
		compose.openDraftComposer("draft-a");
	});
	const reply = kite.openReplyWhenMade(
		() => new Promise((resolve) => (made = resolve)),
		(id) => opened.push(id),
	);
	await act(async () => hold.done(true));
	assert.equal(compose.draftId, "draft-a");
	made("draft-b");
	await reply;
	assert.deepEqual(opened, ["draft-b"]);
});

const WAITING_REPLY =
	"Sending first. The new message opens if the send goes through, unless you go on with something else.";
const type = () => document.getElementById("note").dispatchEvent(new window.Event("input", { bubbles: true }));
const signIn = (user) => {
	localStorage.setItem("kite-session-user", user);
	kite.settleTabAccount(user);
};
const goTo = (path) => window.history.replaceState(null, "", path);

/** A send on its way, during which Reply is pressed: `page.reply()` presses it and answers with what makes its draft. */
async function replyDuringSend(t) {
	const page = { requests: [], account: `user_${Math.random()}` };
	const fetchBefore = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		page.requests.push(`${init?.method ?? "GET"} ${url}`);
		return Response.json({ ok: true });
	};
	function Probe() {
		page.compose = kite.useCompose();
		return null;
	}
	const mounted = await mountHolds(t, createElement(kite.ComposeProvider, null, createElement(Probe)));
	t.after(() => (globalThis.fetch = fetchBefore));
	signIn(page.account);
	const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
	page.toasts = mounted.toasts;
	page.leave = mounted.unmount;
	page.reply = () => {
		let made;
		const done = kite.openReplyWhenMade(
			() => new Promise((resolve) => (made = resolve)),
			(id, late) => page.compose.openDraftComposer(id, undefined, late),
		);
		return (id) =>
			act(async () => {
				made(id);
				await done;
			});
	};
	page.answer = (...answer) =>
		act(async () => {
			hold.done(...answer);
			await settle();
		});
	page.do = (work) => act(async () => (work(), await settle()));
	let hold;
	await act(async () => void (hold = page.compose.holdForSend()));
	page.shown = () => (page.compose.open ? (page.compose.draftId ?? "new") : null);
	return page;
}
const GONE = "DELETE /api/drafts/reply_1";

test("a reply that waits for a send opens once it is accepted, when nothing else was started", async (t) => {
	const page = await replyDuringSend(t);
	await page.reply()("reply_1");
	assert.deepEqual([page.shown(), page.toasts], [null, [WAITING_REPLY]]);
	await page.answer(true);
	assert.deepEqual([page.shown(), page.requests], ["reply_1", []]);
	await page.do(type);
	assert.deepEqual([page.shown(), page.requests], ["reply_1", []], "typing in it later is no reason to delete it");
});

for (const [name, goOn] of [
	["something was typed", type],
	["another message was opened", () => goTo("/inbox/m2")],
	["another mailbox was chosen, which leaves the message", () => goTo("/inbox")],
]) {
	test(`a reply that waits for a send does not open once ${name}, and its draft is deleted`, async (t) => {
		const page = await replyDuringSend(t);
		await page.reply()("reply_1");
		await page.do(goOn);
		assert.deepEqual(page.requests, [], "asked when it would open");
		await page.answer(true);
		assert.deepEqual([page.shown(), page.requests], [null, [GONE]]);
	});

	test(`nor when ${name} before its draft was made`, async (t) => {
		const page = await replyDuringSend(t);
		const made = page.reply();
		await page.do(goOn);
		await made("reply_1");
		await page.answer(true);
		assert.deepEqual([page.shown(), page.requests, page.toasts], [null, [GONE], []]);
	});
}

test("the draft of a waiting reply goes only as it was made: words another tab put in it stay", async (t) => {
	const page = await replyDuringSend(t);
	kite.draftSeen("reply_9", "0123456789abcdef");
	await page.reply()("reply_9");
	await page.do(type);
	await page.answer(true);
	assert.deepEqual(page.requests, ["DELETE /api/drafts/reply_9?expected=0123456789abcdef"]);
});

for (const [name, answer] of [
	["refused", [false]],
	["taken back", [false, true]],
])
	test(`a send that is ${name} gives its composer back: the waiting reply does not open and leaves no draft`, async (t) => {
		const page = await replyDuringSend(t);
		await page.reply()("reply_1");
		await page.answer(...answer);
		assert.deepEqual([page.shown(), page.requests], [null, [GONE]]);
	});

test("of two waiting replies the last one opens, and the draft of the first is deleted", async (t) => {
	const page = await replyDuringSend(t);
	await page.reply()("reply_1");
	await page.reply()("reply_2");
	assert.deepEqual(page.requests, [GONE]);
	await page.answer(true);
	assert.deepEqual([page.shown(), page.requests], ["reply_2", [GONE]]);
});

test("a second reply still being made when the send is answered opens, and not the one that waited", async (t) => {
	const page = await replyDuringSend(t);
	await page.reply()("reply_1");
	const second = page.reply();
	await page.answer(true);
	assert.deepEqual([page.shown(), page.requests], [null, [GONE]]);
	await second("reply_2");
	assert.equal(page.shown(), "reply_2");
});

for (const [name, open, shown] of [
	["New message", (compose) => compose.openComposer(), "new"],
	["a draft", (compose) => compose.openDraftComposer("draft_9"), "draft_9"],
])
	test(`${name} asked for on purpose opens after the send, also after typing and on another page`, async (t) => {
		const page = await replyDuringSend(t);
		await page.reply()("reply_1");
		await page.do(() => open(page.compose));
		assert.deepEqual(page.toasts, [WAITING_REPLY, WAITING]);
		await page.do(type);
		await page.do(() => goTo("/inbox/m2"));
		await page.answer(true);
		assert.deepEqual([page.shown(), page.requests], [shown, [GONE]]);
	});

test("the draft of a waiting reply opened on purpose from Drafts is not deleted, and opens after the send", async (t) => {
	const page = await replyDuringSend(t);
	await page.reply()("reply_chosen");
	await page.do(() => goTo("/drafts/reply_chosen"));
	await page.do(() => page.compose.openDraftComposer("reply_chosen"));
	await page.do(type);
	await page.answer(true);
	assert.deepEqual([page.shown(), page.requests], ["reply_chosen", []]);
});

test("a composer asked for on purpose keeps its place when a reply is made that is not wanted any more", async (t) => {
	const page = await replyDuringSend(t);
	const made = page.reply();
	await page.do(() => page.compose.openComposer());
	await made("reply_1");
	await page.answer(true);
	assert.deepEqual([page.shown(), page.requests], ["new", [GONE]]);
});

test("with another account in the tab the waiting reply does not open, and nothing is asked for it", async (t) => {
	const page = await replyDuringSend(t);
	await page.reply()("reply_1");
	signIn("another_user");
	await page.answer(true);
	assert.deepEqual([page.shown(), page.requests], [null, []]);
});

test("a page that goes while a reply waits leaves no draft", async (t) => {
	const page = await replyDuringSend(t);
	await page.reply()("reply_1");
	await page.leave();
	assert.deepEqual(page.requests, [GONE]);
});

test("a page that goes after its account did asks nothing as somebody else for the reply that waits", async (t) => {
	const switched = await replyDuringSend(t);
	await switched.reply()("reply_2");
	signIn("another_user");
	await switched.leave();
	assert.deepEqual(switched.requests, []);
});
