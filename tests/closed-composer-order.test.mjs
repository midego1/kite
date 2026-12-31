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
 * A composer closes while its last save is on its way, and another one is opened for the same message: every order in
 * which the two saves, the answers and the person can come. `composer()` does with the hook what compose-form.tsx does.
 */
// As use-draft-autosave.ts has it.
const SAVE_LIMIT_MS = 10_000;
const outDir = makeBundleDirectory("kite-closed-order-");
after(() => rmSync(outDir, { recursive: true, force: true }));
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://mail.example.com/" });
for (const key of ["window", "document", "HTMLElement", "Element", "Node", "Event", "localStorage"])
	globalThis[key] = key === "window" ? dom.window : dom.window[key];
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

await build({
	stdin: {
		contents: [
			`export { useDraftAutosave } from "./src/components/compose/use-draft-autosave.ts";`,
			`export * from "./src/components/compose/closed-message-store.ts";`,
			`export { useSendingMessage } from "./src/components/compose/use-sending-message.ts";`,
			`export { useUnsavedNotice } from "./src/components/compose/use-unsaved-notice.ts";`,
			`export { draftSeen, deleteKnownDraft } from "./src/components/compose/draft-versions.ts";`,
			`export { settleConfirmation, subscribeToConfirmations } from "./src/components/ui/confirm-dialog-utils.ts";`,
			`export { draftVersion } from "./src/lib/email/draft-version.ts";`,
			`export { changesWhatIsRead, closedMessageOf, holdsMore } from "./src/components/compose/closed-message-utils.ts";`,
			`export { backInComposer } from "./src/components/compose/draft-snapshot-utils.ts";`,
			`export { requestAgentReview } from "./src/components/compose/agent-review-request.ts";`,
		].join("\n"),
		resolveDir: root,
		sourcefile: "closed-composer-order-entry.js",
	},
	absWorkingDir: root,
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "browser",
	format: "esm",
	external: ["react", "react/*"],
	alias: { "@": join(root, "src") },
	logLevel: "silent",
});

const { createElement, act, useMemo, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const kite = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const settle = () => new Promise((resolve) => setImmediate(resolve));
const turn = () => act(settle);

/** A server whose requests stay open until the test answers them. */
function server(t) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const requests = [];
	const fetchBefore = globalThis.fetch;
	globalThis.fetch = (url, init = {}) =>
		new Promise((resolve) => {
			const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
			requests.push({ method: init.method, url, body, headers: new Headers(init.headers), resolve, answered: false });
		});
	const composers = [];
	async function answer(request, status = 200, json = { draft: { id: "draft_1" } }) {
		request.answered = true;
		await act(async () => {
			request.resolve(Response.json(json, { status }));
			await settle();
		});
		await turn();
	}
	t.after(async () => {
		for (const composer of composers) await composer.close();
		for (let index = 0; index < requests.length; index += 1)
			if (!requests[index].answered) await answer(requests[index], 500, {});
		for (const message of kite.closedMessages()) kite.dropClosedMessage(message.key);
		globalThis.fetch = fetchBefore;
	});
	return {
		requests,
		answer,
		/** What has been asked so far, one line each. */
		asked: () =>
			requests.map(({ method, url, body }) => [method, url.replace("/api/drafts", ""), body?.subject ?? ""].join(" ")),
		async tick(ms) {
			await act(async () => {
				t.mock.timers.tick(ms);
				await settle();
			});
		},
		/** `lost`: the files the message it is opened with had, and that are gone. */
		composer(lost) {
			const composer = composerOn(this, lost);
			composers.push(composer);
			return composer;
		},
	};
}

function composerOn({ tick }, lost) {
	const reactRoot = createRoot(document.createElement("div"));
	const state = { unsaved: null, files: [], storedFiles: [] };
	const apply = (current, next) => (typeof next === "function" ? next(current) : next);
	const setters = {
		setDraftId: () => {},
		setAttachments: (next) => (state.files = apply(state.files, next)),
		setStoredAttachments: (next) => (state.storedFiles = apply(state.storedFiles, next)),
		reportError: () => {},
		setUnsaved: (next) => (state.unsaved = apply(state.unsaved, next)),
	};
	const describe = (snapshot, draftId, stored) => ({
		...kite.closedMessageOf(snapshot, draftId, {
			account: null,
			attachments: [...state.storedFiles, ...stored],
			agent: null,
			scheduledAt: null,
		}),
		files: snapshot.attachments,
	});
	let autosave;
	let beginSending;
	let notices = [];
	const pages = [];
	let mounted = true;
	let shown = null;
	function Harness({ subject, files: given, ready }) {
		// As in the form, files a notice's button brings back are there in the same render as what it started.
		const [back, setBack] = useState(null);
		const files = back?.given === given ? back.files : given;
		const snapshot = useMemo(
			() => (subject === null ? null : { payload: { subject, html: "" }, attachments: files, storeAttachments: true }),
			[subject, files],
		);
		autosave = kite.useDraftAutosave(snapshot, setters, { ready, describe });
		({ beginSending } = kite.useSendingMessage());
		notices = kite.useUnsavedNotice({
			formRef: { current: null },
			unsaved: state.unsaved,
			setUnsaved: setters.setUnsaved,
			draftId: autosave.draftSaves.draftId,
			storedAttachments: state.storedFiles,
			lost,
			autosave,
			showDraft(draft) {
				state.files = [];
				state.storedFiles = draft.attachments ?? [];
				autosave.draftSaves.reset(draft.id);
				pages.push(draft.subject);
			},
			listFiles: setters.setStoredAttachments,
			leaveDraft(recovered) {
				state.files = [...recovered, ...state.files];
				setBack({ given, files: state.files });
				state.storedFiles = [];
			},
			reportError: () => {},
		});
		return null;
	}
	async function show(subject, { files = state.files, ready = true } = {}) {
		shown = subject;
		state.files = files;
		await act(async () => reactRoot.render(createElement(Harness, { subject, files, ready })));
	}
	return {
		state,
		show,
		autosave: () => autosave,
		/** Shows `subject` and lets the debounce run out. */
		async type(subject, options) {
			await show(subject, options);
			await tick(900);
		},
		/** Opens the composer for a draft, as the draft load does; the words it shows. */
		async open(draftId, chosen) {
			await show(null);
			let message;
			await act(async () => {
				message = autosave.takeIn(draftId, chosen);
				autosave.draftSaves.reset(message ? message.draft.id || null : draftId);
				if (!message) autosave.markOpened();
			});
			state.storedFiles = message?.draft.attachments ?? [];
			if (message) await show(message.draft.subject, { files: message.files });
			return message?.draft.subject ?? null;
		},
		words: () => shown,
		async close() {
			if (!mounted) return;
			mounted = false;
			await act(async () => reactRoot.unmount());
			await turn();
		},
		/**
		 * What compose-form.tsx does for Send. Resolves when the click has been handled; `message.request` settles, with
		 * the draft it names, when the request leaves.
		 */
		async clickSend() {
			const snapshot = { payload: { subject: shown, html: "" }, attachments: state.files, storeAttachments: true };
			const message = beginSending(snapshot, autosave.describer(), autosave.draftSaves.draftId);
			autosave.handOver(message.goneOn);
			const { files } = state;
			await act(async () => {
				message.request = (async () => {
					const earlier = await autosave.leaveEarlier(files);
					autosave.cancelPendingSave();
					await autosave.settleForSend();
					const id = autosave.draftSaves.draftId ?? earlier;
					autosave.requestLeaves();
					autosave.cancelPendingSave();
					autosave.draftSaves.reset(null);
					message.left = { id, files: files.filter((file) => !autosave.storedUploads.has(file.id)) };
					return id;
				})();
				await settle();
			});
			return message;
		},
		/** Send, up to the request; the draft it names. */
		async send() {
			const message = await this.clickSend();
			const id = await message.request;
			await show(null);
			await act(async () => message.over());
			return id;
		},
		/** What the composer says about its draft: the words, and the names of the buttons. */
		async says() {
			await show(shown);
			return notices.filter(Boolean).map(({ message, retry, actions, dismiss }) => ({
				message,
				buttons: [
					...(actions ?? []).map(({ label }) => label),
					...(retry ? ["Try again"] : dismiss ? ["Dismiss"] : []),
				],
			}));
		},
		/** Presses that button, and answers the question it asks. */
		async press(name, confirm = true) {
			await show(shown);
			const { run } = notices.flatMap((notice) => notice?.actions ?? []).find(({ label }) => label === name);
			await act(async () => {
				void run();
				await settle();
				const stop = kite.subscribeToConfirmations((asked) => asked && kite.settleConfirmation(asked.id, confirm));
				stop();
				await settle();
			});
			await show(pages.pop() ?? shown);
		},
		async removeFile(id) {
			await act(async () => {
				autosave.fileRemoved(id);
				setters.setStoredAttachments((files) => files.filter((file) => file.id !== id));
			});
		},
		/** What compose-form.tsx does for Delete draft; the draft it deletes. */
		async remove() {
			let id;
			await act(async () => {
				const earlier = await autosave.leaveEarlier();
				autosave.cancelPendingSave();
				id = (await autosave.draftSaves.cancel()) ?? earlier;
				autosave.draftSaves.reset(null);
			});
			await show(null);
			return id;
		},
	};
}

const kept = () => kite.closedMessages().map((message) => [message.draft.subject, message.saving]);
/** How many listeners ask before the page goes. */
let askers = 0;
for (const [name, step] of [
	["addEventListener", 1],
	["removeEventListener", -1],
]) {
	const original = window[name].bind(window);
	window[name] = (type, ...rest) => {
		if (type === "beforeunload") askers += step;
		return original(type, ...rest);
	};
}
const leavingAsks = () => {
	const event = new dom.window.Event("beforeunload", { cancelable: true });
	window.dispatchEvent(event);
	return event.defaultPrevented;
};

/** A composer of a stored draft that types `LAST` and closes; its save is on its way. */
async function closedWithSaveUnderWay(t) {
	const s = server(t);
	const a = s.composer();
	await a.open("draft_1");
	await a.show("As stored");
	await a.show("LAST");
	await a.close();
	assert.deepEqual(s.asked(), ["PATCH /draft_1 LAST"]);
	return { s, a };
}

test("a closed composer's message is kept while its save is on its way, unsaid, and goes when it works", async (t) => {
	const { s } = await closedWithSaveUnderWay(t);
	assert.deepEqual(kept(), [["LAST", true]]);
	assert.equal(leavingAsks(), true);
	await s.answer(s.requests[0]);
	assert.deepEqual(kept(), []);
	assert.equal(leavingAsks(), false);
});

test("it is said to be unsaved once its save has failed", async (t) => {
	const { s } = await closedWithSaveUnderWay(t);
	await s.answer(s.requests[0], 503, {});
	assert.deepEqual(kept(), [["LAST", false]]);
	assert.equal(leavingAsks(), true);
});

test("a save that hangs is said to have failed, and a late answer that worked takes the notice away", async (t) => {
	const { s } = await closedWithSaveUnderWay(t);
	await s.tick(SAVE_LIMIT_MS - 1);
	assert.deepEqual(kept(), [["LAST", true]]);
	await s.tick(1);
	assert.deepEqual(kept(), [["LAST", false]]);
	assert.equal(s.requests.length, 1, "nothing is sent beside the hanging save");
	await s.answer(s.requests[0]);
	assert.deepEqual(kept(), []);
});

test("a late answer that failed leaves it", async (t) => {
	const { s } = await closedWithSaveUnderWay(t);
	await s.tick(SAVE_LIMIT_MS);
	await s.answer(s.requests[0], 500, {});
	assert.deepEqual(kept(), [["LAST", false]]);
});

test("opened again while the save is on its way, the words are there, and the new save goes after the old", async (t) => {
	const { s } = await closedWithSaveUnderWay(t);
	const b = s.composer();
	assert.equal(await b.open("draft_1"), "LAST");
	assert.deepEqual(kept(), [], "the open composer holds it now");
	await b.type("LAST and more");
	assert.equal(s.requests.length, 1, "it waits, so the older words cannot land over the newer ones");
	assert.equal(leavingAsks(), true);
	await s.answer(s.requests[0]);
	assert.deepEqual(s.asked(), ["PATCH /draft_1 LAST", "PATCH /draft_1 LAST and more"]);
	await s.answer(s.requests[1]);
	assert.equal(leavingAsks(), false);
});

test("the old save fails after the message was opened again: nothing is said, and the new composer saves it", async (t) => {
	const { s } = await closedWithSaveUnderWay(t);
	const b = s.composer();
	await b.open("draft_1");
	await s.answer(s.requests[0], 503, {});
	assert.deepEqual(kept(), []);
	await s.tick(900);
	assert.deepEqual(s.asked(), ["PATCH /draft_1 LAST", "PATCH /draft_1 LAST"]);
});

test("closed again before anything is stored, one message is kept, with what was typed last", async (t) => {
	const { s } = await closedWithSaveUnderWay(t);
	const b = s.composer();
	await b.open("draft_1");
	await b.show("LAST and SECOND");
	await b.close();
	assert.deepEqual(kept(), [["LAST and SECOND", true]]);
	await s.answer(s.requests[0], 503, {});
	assert.deepEqual(s.asked(), ["PATCH /draft_1 LAST", "PATCH /draft_1 LAST and SECOND"]);
	await s.answer(s.requests[1], 503, {});
	// The closing composer tries once more before it says so.
	for (const request of s.requests.slice(2)) await s.answer(request, 503, {});
	assert.deepEqual(kept(), [["LAST and SECOND", false]]);
});

test("a third composer waits for both before it", async (t) => {
	const { s } = await closedWithSaveUnderWay(t);
	const b = s.composer();
	await b.open("draft_1");
	await b.show("Second");
	await b.close();
	const c = s.composer();
	assert.equal(await c.open("draft_1"), "Second");
	await c.type("Third");
	assert.equal(s.requests.length, 1);
	await s.answer(s.requests[0]);
	await s.answer(s.requests[1]);
	assert.deepEqual(s.asked(), ["PATCH /draft_1 LAST", "PATCH /draft_1 Second", "PATCH /draft_1 Third"]);
});

test("opened again after the save failed, the kept words are taken", async (t) => {
	const { s } = await closedWithSaveUnderWay(t);
	await s.answer(s.requests[0], 503, {});
	const b = s.composer();
	assert.equal(await b.open("draft_1"), "LAST");
	assert.deepEqual(kept(), []);
});

test("a message a composer did not take in is not replaced by its own: both are kept", async (t) => {
	const { s } = await closedWithSaveUnderWay(t);
	await s.answer(s.requests[0], 503, {});
	const b = s.composer();
	await b.show("Written beside it");
	await act(async () => b.autosave().draftSaves.reset("draft_1"));
	await b.close();
	await s.answer(s.requests[1], 503, {});
	for (const request of s.requests.slice(2)) await s.answer(request, 503, {});
	assert.deepEqual(kept(), [
		["LAST", false],
		["Written beside it", false],
	]);
});

test("sent meanwhile: nothing waiting goes out, and the message does not come back", async (t) => {
	const { s } = await closedWithSaveUnderWay(t);
	const b = s.composer();
	await b.open("draft_1");
	await b.type("LAST and sent");
	await b.type("LAST and sent at last");
	assert.equal(await b.send(), "draft_1", "without waiting for the save that hangs");
	await s.answer(s.requests[0], 404, {});
	assert.deepEqual(kept(), []);
	assert.equal(s.requests.length, 1);
});

test("deleted meanwhile: nothing waiting goes out, and the message does not come back", async (t) => {
	const { s } = await closedWithSaveUnderWay(t);
	const b = s.composer();
	await b.open("draft_1");
	await b.type("LAST and gone");
	assert.equal(await b.remove(), "draft_1");
	await s.answer(s.requests[0], 503, {});
	assert.deepEqual(kept(), []);
	assert.equal(s.requests.length, 1);
});

/** A new message closed while the request that creates its draft is on its way, and then hangs. */
async function closedBeforeTheDraftExists(t) {
	const s = server(t);
	const a = s.composer();
	await a.show("NEW");
	await a.close();
	assert.deepEqual(s.asked(), ["POST  NEW"]);
	await s.tick(SAVE_LIMIT_MS);
	assert.deepEqual(kept(), [["NEW", false]]);
	return { s, message: kite.closedMessages()[0] };
}

test("a new message opened again before its draft exists does not become two drafts", async (t) => {
	const { s, message } = await closedBeforeTheDraftExists(t);
	const b = s.composer();
	assert.equal(await b.open(null, message), "NEW");
	await b.type("NEW and more");
	assert.equal(s.requests.length, 1);
	await s.answer(s.requests[0]);
	assert.deepEqual(s.asked(), ["POST  NEW", "PATCH /draft_1 NEW and more"]);
});

for (const [name, leave] of [
	["sent", (composer) => composer.send()],
	["deleted", (composer) => composer.remove()],
])
	test(`a new message ${name} before its first draft exists: that draft is deleted when it arrives`, async (t) => {
		const { s, message } = await closedBeforeTheDraftExists(t);
		const b = s.composer();
		await b.open(null, message);
		await b.type("NEW and done");
		assert.equal(await leave(b), null);
		await s.answer(s.requests[0]);
		assert.deepEqual(s.asked(), ["POST  NEW", "DELETE /draft_1 "]);
		assert.deepEqual(kept(), []);
	});

test("a new message given up from its notice does not turn up as a draft later", async (t) => {
	const { s, message } = await closedBeforeTheDraftExists(t);
	await act(async () => {
		message.closing.cancel();
		kite.dropClosedMessage(message.key);
	});
	await s.answer(s.requests[0]);
	assert.deepEqual(s.asked(), ["POST  NEW", "DELETE /draft_1 "]);
	assert.deepEqual(kept(), []);
});

test("a file the closed composer is still storing is not stored a second time by the next one", async (t) => {
	const s = server(t);
	const a = s.composer();
	const file = { id: "local-file", file: new File(["Agenda"], "agenda.txt", { type: "text/plain" }) };
	const row = { id: "stored-file", filename: "agenda.txt", size: 6 };
	await a.type("With a file", { files: [file] });
	await s.answer(s.requests[0]);
	assert.equal(s.requests.length, 2, "the file is on its way");
	await a.close();
	const b = s.composer();
	await b.open("draft_1");
	await b.type("With a file, and words");
	await s.answer(s.requests[1], 200, { attachments: [row] });
	for (let index = 2; index < s.requests.length; index += 1) await s.answer(s.requests[index]);
	assert.equal(s.requests.filter((request) => request.url.endsWith("/attachments")).length, 1);
	assert.deepEqual(b.state.files, []);
	assert.deepEqual(b.state.storedFiles, [row]);
	assert.equal(b.autosave().storedUploads.has("local-file"), true);
});

test("a file that takes long to store is not said to be unsaved, and leaving still asks", async (t) => {
	const s = server(t);
	const a = s.composer();
	const file = { id: "local-file", file: new File(["Agenda"], "agenda.txt", { type: "text/plain" }) };
	await a.type("With a file", { files: [file] });
	await s.answer(s.requests[0]);
	await a.close();
	await s.tick(SAVE_LIMIT_MS);
	assert.deepEqual(kept(), [["With a file", true]]);
	assert.equal(leavingAsks(), true);
	await s.answer(s.requests[1], 200, { attachments: [{ id: "stored-file", filename: "agenda.txt", size: 6 }] });
	for (let index = 2; index < s.requests.length; index += 1) await s.answer(s.requests[index]);
	assert.deepEqual(kept(), []);
});

test("leaving asks from the first change, and not for a draft nobody changed", async (t) => {
	const s = server(t);
	const a = s.composer();
	await a.open("draft_1");
	await a.show("As stored");
	assert.equal(leavingAsks(), false);
	assert.equal(askers, 0, "no listener without changes (boot-stall-utils.ts)");
	await a.show("Changed");
	assert.equal(leavingAsks(), true, "before the debounce ran out");
	await s.tick(900);
	assert.equal(leavingAsks(), true, "while the save is on its way");
	await s.answer(s.requests[0]);
	assert.equal(leavingAsks(), false);
	await a.show("As stored");
	assert.equal(leavingAsks(), true, "back to how it was, which the draft no longer holds");
	await a.close();
	await s.answer(s.requests[1]);
	assert.equal(askers, 0, "nothing is left listening");
});

test("a hanging save is said in the open composer, Try again answers, and nothing overtakes it", async (t) => {
	const s = server(t);
	const a = s.composer();
	await a.type("first");
	await s.tick(SAVE_LIMIT_MS);
	assert.equal(a.state.unsaved.again, true);
	await a.type("second");
	let tried;
	await act(async () => {
		void a
			.autosave()
			.save({ payload: { subject: "second" }, attachments: [], storeAttachments: true })
			.then((saved) => (tried = saved));
		await settle();
	});
	await s.tick(SAVE_LIMIT_MS);
	assert.equal(tried, false);
	assert.equal(s.requests.length, 1);
	await s.answer(s.requests[0]);
	assert.equal(s.requests.length, 2);
	await s.answer(s.requests[1]);
	assert.equal(a.state.unsaved, null);
});

test("a draft deleted or sent elsewhere is said to be so, with nothing to try again", async (t) => {
	const s = server(t);
	const a = s.composer();
	await a.open("draft_1");
	await a.show("As stored");
	await a.type("Changed");
	await s.answer(s.requests[0], 404, { error: "Draft not found" });
	assert.match(a.state.unsaved.message, /deleted or sent somewhere else/);
	assert.equal(a.state.unsaved.again, false);
	await a.close();
	for (const request of s.requests.slice(1)) await s.answer(request, 404, {});
	assert.deepEqual(kept(), [["Changed", false]]);
	assert.equal(kite.closedMessages()[0].gone, true);
});

test("a draft closed as it was opened, before its mailbox's signature came in, is not said to be unsaved", async (t) => {
	const s = server(t);
	const a = s.composer();
	await a.open("draft_1");
	await a.show("Body", { ready: false });
	await a.show("Body -- signature");
	assert.equal(leavingAsks(), false);
	await a.close();
	await s.answer(s.requests[0], 503, {});
	assert.deepEqual(kept(), []);
});

/*
 * Send (point by point as in compose-form.tsx): from the click until the server has answered the message is asked about
 * and, once its composer is closed, on screen as not sent yet; then it is gone, or back.
 */
const sendingState = () =>
	kite.closedMessages().map(({ draft, sending, refusal }) => [draft.subject, sending ?? refusal]);

/** A composer of a stored draft whose save hangs, after Send. */
async function sentWhileTheSaveHangs(t, open = true) {
	const s = server(t);
	const a = s.composer();
	if (open) await a.open("draft_1");
	await a.type("LAST");
	assert.equal(s.requests.length, 1, "its save is on its way");
	const message = await a.clickSend();
	return { s, a, message };
}

test("sent while a save hangs: leaving asks and, once closed, a notice says it has not been sent", async (t) => {
	const { s, a, message } = await sentWhileTheSaveHangs(t);
	assert.equal(leavingAsks(), true, "from the click");
	assert.deepEqual(sendingState(), [["LAST", "attended"]]);
	await a.close();
	assert.deepEqual(sendingState(), [["LAST", "alone"]], "and no second copy that could be sent again");
	assert.equal(leavingAsks(), true);
	assert.equal(kite.closedMessageFor("draft_1"), null, "no composer takes it");
	await act(async () => message.over());
	assert.deepEqual(kept(), []);
	assert.equal(leavingAsks(), false);
	await s.answer(s.requests[0]);
	assert.deepEqual(kept(), []);
});

test("a send goes on without the text of a save that hangs, and that save changes nothing later", async (t) => {
	const { s, a, message } = await sentWhileTheSaveHangs(t);
	let left = false;
	void message.request.then(() => (left = true));
	await s.tick(2_000);
	await turn();
	assert.equal(left, true);
	assert.equal(message.left.id, "draft_1");
	await a.show(null);
	await act(async () => message.over());
	await s.answer(s.requests[0]);
	assert.equal(s.requests.length, 1);
	assert.equal(a.state.unsaved, null);
});

test("a send does not wait for a hanging save that creates the draft, which is deleted when it arrives", async (t) => {
	const { s, a, message } = await sentWhileTheSaveHangs(t, false);
	await s.tick(2_000);
	await turn();
	assert.equal(message.left.id, null);
	await a.show(null);
	await act(async () => message.over());
	await s.answer(s.requests[0]);
	assert.deepEqual(s.asked(), ["POST  LAST", "DELETE /draft_1 "]);
});

test("a save that is answered in time is waited for, so the send names its draft", async (t) => {
	const { s, message } = await sentWhileTheSaveHangs(t, false);
	await s.answer(s.requests[0]);
	assert.equal(message.left.id, "draft_1");
	await act(async () => message.over());
});

test("a send waits for a file on its way to the draft, and does not send it a second time", async (t) => {
	const s = server(t);
	const a = s.composer();
	const file = { id: "local-file", file: new File(["Agenda"], "agenda.txt", { type: "text/plain" }) };
	await a.type("With a file", { files: [file] });
	await s.answer(s.requests[0]);
	const message = await a.clickSend();
	await s.tick(2_000);
	await turn();
	assert.equal(message.left, undefined, "the file is still on its way");
	await a.close();
	assert.deepEqual(sendingState(), [["With a file", "alone"]]);
	await s.answer(s.requests[1], 200, { attachments: [{ id: "stored-file", filename: "agenda.txt", size: 6 }] });
	assert.deepEqual(message.left, { id: "draft_1", files: [] });
	await act(async () => message.over());
});

test("words typed while a file is stored do not hold up the send when their own save hangs", async (t) => {
	const s = server(t);
	const a = s.composer();
	const file = { id: "local-file", file: new File(["Agenda"], "agenda.txt", { type: "text/plain" }) };
	await a.type("With a file", { files: [file] });
	await s.answer(s.requests[0]);
	const message = await a.clickSend();
	await s.tick(2_000);
	await a.type("With a file, and more");
	await s.answer(s.requests[1], 200, { attachments: [{ id: "stored-file", filename: "agenda.txt", size: 6 }] });
	await s.tick(2_000);
	await turn();
	assert.deepEqual(message.left, { id: "draft_1", files: [] });
	await act(async () => message.over());
});

test("a file removed while Keep mine reads the draft is not listed again", async (t) => {
	const { s, a } = await changedElsewhere(t);
	a.state.storedFiles = [{ id: "file_1", filename: "agenda.txt", size: 6 }];
	await a.press("Keep mine");
	const read = s.requests.at(-1);
	assert.equal(read.method ?? "GET", "GET");
	await a.removeFile("file_1");
	await s.answer(read, 200, {
		draft: { id: "draft_1", version: OTHER, attachments: [{ id: "file_1", filename: "agenda.txt", size: 6 }] },
	});
	assert.deepEqual(a.state.storedFiles, []);
});

test("a file removed while Show the other one reads the draft is not listed again", async (t) => {
	const { s, a } = await changedElsewhere(t);
	a.state.storedFiles = [{ id: "file_1", filename: "agenda.txt", size: 6 }];
	await a.press("Show the other one");
	const read = s.requests.at(-1);
	assert.equal(read.method ?? "GET", "GET");
	await a.removeFile("file_1");
	await s.answer(read, 200, {
		draft: { id: "draft_1", version: OTHER, attachments: [{ id: "file_1", filename: "agenda.txt", size: 6 }] },
	});
	assert.deepEqual(a.state.storedFiles, []);
});

test("refused after its composer closed: the message is kept, with why, and opens again with its files", async (t) => {
	const { s, a, message } = await sentWhileTheSaveHangs(t);
	await a.close();
	await s.tick(2_000);
	await act(async () => assert.equal(message.refused("Sending is off", "draft_1"), false));
	assert.deepEqual(sendingState(), [["LAST", "Sending is off"]]);
	assert.equal(leavingAsks(), true);
	const b = s.composer();
	assert.equal(await b.open("draft_1"), "LAST");
	assert.deepEqual(kept(), []);
});

test("refused while its composer is there: that has the message back, and nothing is kept beside it", async (t) => {
	const { s, a, message } = await sentWhileTheSaveHangs(t);
	await s.tick(2_000);
	await act(async () => {
		assert.equal(message.refused("Sending is off", "draft_1"), true);
		a.autosave().takeUp();
		a.autosave().draftSaves.reset("draft_1");
	});
	assert.deepEqual(kept(), []);
	await a.type("LAST, better");
	assert.equal(leavingAsks(), true);
	await s.answer(s.requests.at(-1));
	assert.equal(leavingAsks(), false);
});

test("two sends behind each other are each kept until their own answer", async (t) => {
	const { s, a, message } = await sentWhileTheSaveHangs(t);
	await a.close();
	const b = s.composer();
	await b.show("Second");
	const second = await b.clickSend();
	await b.close();
	assert.deepEqual(sendingState(), [
		["LAST", "alone"],
		["Second", "alone"],
	]);
	await act(async () => message.over());
	assert.deepEqual(sendingState(), [["Second", "alone"]]);
	await act(async () => second.over());
	assert.equal(leavingAsks(), false);
});

/* One draft, two tabs: the server refuses a save made on another version (409 DRAFT_CHANGED). */
const OTHER = "0123456789abcdef";
const changed = { error: "This draft was changed somewhere else", code: "DRAFT_CHANGED", version: OTHER };

/** A composer whose save was refused because the draft was changed somewhere else. */
async function changedElsewhere(t) {
	const s = server(t);
	const a = s.composer();
	kite.draftSeen("draft_1", undefined);
	kite.draftSeen("draft_1", "aaaaaaaaaaaaaaaa");
	t.after(() => kite.draftSeen("draft_1", undefined));
	await a.open("draft_1");
	await a.show("As stored");
	await a.type("Mine");
	assert.deepEqual(s.requests[0].body.expected, ["aaaaaaaaaaaaaaaa"], "the save says what it was made on");
	await s.answer(s.requests[0], 409, changed);
	return { s, a };
}

test("changed somewhere else: the composer says it, offers both, and saves nothing over it", async (t) => {
	const { s, a } = await changedElsewhere(t);
	const [notice] = await a.says();
	assert.match(notice.message, /changed somewhere else/);
	assert.deepEqual(notice.buttons, ["Keep mine", "Show the other one"]);
	assert.equal(leavingAsks(), true);
	await a.type("Mine, and more");
	assert.equal(s.requests.length, 1);
});

test("Keep mine asks first, then saves over the version that was shown to be there, and no newer one", async (t) => {
	const { s, a } = await changedElsewhere(t);
	await a.press("Keep mine", false);
	assert.equal(s.requests.length, 1);
	await a.press("Keep mine");
	assert.equal(s.requests[1].url, "/api/drafts/draft_1", "the files the draft holds now");
	await s.answer(s.requests[1], 200, { draft: { id: "draft_1", attachments: [] } });
	assert.equal(s.requests[2].body.subject, "Mine");
	assert.ok(s.requests[2].body.expected.includes(OTHER));
	await s.answer(s.requests[2]);
	assert.deepEqual(await a.says(), []);
	assert.equal(leavingAsks(), false);
});

test("Show the other one puts that version in the composer, and nothing asks any more", async (t) => {
	const { s, a } = await changedElsewhere(t);
	await a.press("Show the other one");
	await s.answer(s.requests[1], 200, { draft: { id: "draft_1", subject: "Theirs", version: OTHER, attachments: [] } });
	await a.show("Theirs");
	assert.deepEqual(await a.says(), []);
	assert.equal(leavingAsks(), false);
	await a.type("Theirs, and mine");
	assert.ok(s.requests.at(-1).body.expected.includes(OTHER));
});

test("closed while two versions are there: mine is kept, and Open again asks the same", async (t) => {
	const { s, a } = await changedElsewhere(t);
	await a.close();
	for (const request of s.requests.slice(1)) await s.answer(request, 409, changed);
	assert.deepEqual(kept(), [["Mine", false]]);
	const b = s.composer();
	assert.equal(await b.open("draft_1"), "Mine");
	await b.type("Mine again");
	await s.answer(s.requests.at(-1), 409, changed);
	assert.deepEqual((await b.says())[0].buttons, ["Keep mine", "Show the other one"]);
});

test("one tab: saves that fail, hang and come late never make a version of somebody else", async (t) => {
	const s = server(t);
	const a = s.composer();
	const versions = ["aaaaaaaaaaaaaaaa"];
	kite.draftSeen("draft_1", undefined);
	kite.draftSeen("draft_1", versions[0]);
	t.after(() => kite.draftSeen("draft_1", undefined));
	const versionOf = ({ subject }) => kite.draftVersion({ subject });
	await a.open("draft_1");
	await a.show("As stored");
	await a.type("One");
	// The server wrote it, and its answer got lost.
	await s.answer(s.requests[0], 502, {});
	await a.type("Two");
	assert.ok(s.requests[1].body.expected.includes(versionOf(s.requests[0].body)));
	assert.ok(s.requests[1].body.expected.includes(versions[0]), "it may not have written it either");
	await s.answer(s.requests[1]);
	await a.type("Three");
	assert.ok(s.requests[2].body.expected.includes(versionOf(s.requests[1].body)));
	// Closed with that save hanging, and opened again.
	await a.close();
	const b = s.composer();
	await b.open("draft_1");
	await b.type("Four");
	await s.answer(s.requests[2]);
	assert.ok(s.requests[3].body.expected.includes(versionOf(s.requests[2].body)));
	await s.answer(s.requests[3]);
	assert.deepEqual(await b.says(), []);
});

test("a draft sent from here is deleted only in a version from here", async (t) => {
	const { s, a } = await changedElsewhere(t);
	void kite.deleteKnownDraft("draft_1");
	const { method, url, headers } = s.requests[1];
	assert.equal(method, "DELETE");
	assert.match(url, /^\/api\/drafts\/draft_1\?expected=/);
	assert.ok(!url.includes(OTHER));
	// Both are compared with the draft as the primary database has it, never with a replica that is behind.
	assert.equal(headers.get("x-kite-read-primary"), "1");
	assert.equal(s.requests[0].headers.get("x-kite-read-primary"), "1");
	await s.answer(s.requests[1]);
	await a.close();
});

/* The draft was deleted, or sent, somewhere else: no save or send can work on it any more. */
test("gone elsewhere: Save as a new draft saves everything there still is, and names what is not", async (t) => {
	const s = server(t);
	const a = s.composer();
	await a.open("draft_1");
	a.state.storedFiles = [{ id: "forwarded", filename: "contract.pdf", size: 9 }];
	const file = { id: "local-file", file: new File(["Agenda"], "agenda.txt", { type: "text/plain" }) };
	await a.type("With files", { files: [file] });
	await s.answer(s.requests[0]);
	await s.answer(s.requests[1], 200, { attachments: [{ id: "stored-file", filename: "agenda.txt", size: 6 }] });
	await a.type("With files, changed");
	await s.answer(s.requests.at(-1), 404, { error: "Draft not found" });
	assert.deepEqual((await a.says())[0].buttons, ["Save as a new draft"]);
	const before = s.requests.length;
	await a.press("Save as a new draft");
	assert.equal(s.asked()[before], "POST  With files, changed");
	assert.equal(s.requests[before].body.expected, undefined);
	await s.answer(s.requests[before], 200, { draft: { id: "draft_2" } });
	const upload = s.requests[before + 1];
	assert.equal(upload.url, "/api/drafts/draft_2/attachments");
	assert.deepEqual(
		upload.body.getAll("attachments").map(({ name }) => name),
		["agenda.txt"],
	);
	await s.answer(upload, 200, { attachments: [{ id: "stored-again", filename: "agenda.txt", size: 6 }] });
	const said = await a.says();
	assert.equal(said.length, 1);
	assert.match(said[0].message, /contract\.pdf/);
	assert.doesNotMatch(said[0].message, /agenda/);
	assert.equal(leavingAsks(), false);
});

test("a file removed here stays removed when an earlier composer's save is answered later", async (t) => {
	const s = server(t);
	const a = s.composer();
	const file = { id: "local-file", file: new File(["Agenda"], "agenda.txt", { type: "text/plain" }) };
	const row = { id: "stored-file", filename: "agenda.txt", size: 6 };
	await a.type("With a file", { files: [file] });
	await s.answer(s.requests[0]);
	await s.answer(s.requests[1], 200, { attachments: [row] });
	await a.show("With a file, and words");
	await a.close();
	const late = s.requests.at(-1);
	const b = s.composer();
	await b.open("draft_1");
	assert.deepEqual(b.state.storedFiles, [row]);
	await b.removeFile(row.id);
	await s.answer(late);
	assert.deepEqual(b.state.storedFiles, []);
});

test("a save cut off by a reload is still this tab's own when it lands after it", async (t) => {
	const s = server(t);
	const a = s.composer();
	kite.draftSeen("draft_1", undefined);
	kite.draftSeen("draft_1", "aaaaaaaaaaaaaaaa");
	await a.open("draft_1");
	await a.show("As stored");
	await a.type("On its way");
	// A page that loads again reads what this one left.
	const reloaded = await import(`${pathToFileURL(join(outDir, "entry.mjs")).href}?reloaded`);
	reloaded.draftSeen("draft_1", "aaaaaaaaaaaaaaaa");
	void reloaded.deleteKnownDraft("draft_1");
	const { url: path } = s.requests.at(-1);
	assert.ok(path.includes(kite.draftVersion({ subject: "On its way" })));
	assert.ok(path.includes("aaaaaaaaaaaaaaaa"));
	kite.draftSeen("draft_1", undefined);
});

test("words written while the other version is read are not replaced by it unasked", async (t) => {
	const { s, a } = await changedElsewhere(t);
	await a.press("Show the other one");
	await a.show("Mine, and written meanwhile");
	await s.answer(s.requests[1], 200, { draft: { id: "draft_1", subject: "Theirs", version: OTHER, attachments: [] } });
	assert.deepEqual((await a.says())[0].buttons, ["Keep mine", "Show the other one"]);
	assert.equal(leavingAsks(), true);
	let question = null;
	kite.subscribeToConfirmations((asked) => (question = asked))();
	assert.match(question.title, /Show the other version/);
	await act(async () => kite.settleConfirmation(question.id, false));
	assert.equal(a.words(), "Mine, and written meanwhile");
});

test("a save answered after the other version was shown does not take that version's place", async (t) => {
	const s = server(t);
	t.after(() => kite.draftSeen("draft_1", undefined));
	kite.draftSeen("draft_1", undefined);
	kite.draftSeen("draft_1", "aaaaaaaaaaaaaaaa");
	const a = s.composer();
	await a.open("draft_1");
	await a.show("As stored");
	await a.type("Hanging");
	kite.draftSeen("draft_1", OTHER);
	await s.answer(s.requests[0]);
	await a.type("On from the other one");
	const { expected } = s.requests[1].body;
	assert.ok(expected.includes(OTHER));
	assert.ok(expected.includes(kite.draftVersion({ subject: "Hanging" })), "that save may have landed last");
});

test("after a send review is ready, what is written on is asked about and kept again", async (t) => {
	const s = server(t);
	const a = s.composer();
	await a.open("draft_1");
	await a.show("As stored");
	await a.show("For review");
	const message = await a.clickSend();
	await act(async () => {
		message.over();
		a.autosave().handBack();
	});
	assert.equal(leavingAsks(), false, "the draft holds what is reviewed");
	await a.show("Changed after the review");
	assert.equal(leavingAsks(), true);
	await a.close();
	assert.deepEqual(kept(), [["Changed after the review", true]]);
});

test("a file stored for a review that fails after closing is not stored again, and can still be given back", async (t) => {
	const s = server(t);
	const file = { id: "local-file", file: new File(["Agenda"], "agenda.txt", { type: "text/plain" }) };
	const row = { id: "stored-file", filename: "agenda.txt", size: 6 };
	const a = s.composer();
	await a.open("draft_1");
	await a.show("For review", { files: [file] });
	const message = await a.clickSend();
	const { filesStored } = a.autosave();
	await a.close();
	await act(async () => {
		filesStored([file], [row]);
		message.refused("Could not create review", "draft_1");
	});
	const b = s.composer();
	await b.open("draft_1");
	assert.deepEqual([b.state.files, b.state.storedFiles], [[], [row]]);
	assert.equal(b.autosave().originalOf(row.id), file.file, "for a new draft, when this one is gone");
});

/* What is typed after the click on Send is not in the message that goes out. */
const LATER = "LAST, and more";
const all = () =>
	kite.closedMessages().map(({ draft, draftId, sending, refusal, later }) => ({
		words: draft.subject,
		draftId,
		state: sending ?? (refusal === undefined ? (later ? "later" : "unsaved") : refusal),
	}));

for (const [save, status] of [
	["works", 200],
	["fails", 503],
	["hangs", null],
])
	for (const saved of [false, true])
		for (const closes of ["before the request", "after the request", "never"])
			for (const [answer, end, expected] of [
				["accepted", (m) => m.over(), { words: LATER, draftId: null, state: "later" }],
				["refused", (m) => m.refused("Sending is off", "draft_1"), { state: "Sending is off" }],
				["not known", (m) => m.refused(null, "draft_1"), { state: null }],
			]) {
				const name = `the save ${save}, ${saved ? "its own save asked for" : "at once"}, closed ${closes}, ${answer}`;
				test(`words typed after Send are kept, once: ${name}`, async (t) => {
					const { s, a, message } = await sentWhileTheSaveHangs(t);
					if (saved) await a.type(LATER);
					else await a.show(LATER);
					if (closes === "before the request") {
						await a.close();
						assert.deepEqual(all(), [{ words: "LAST", draftId: "draft_1", state: "alone" }]);
						assert.equal(kite.closedMessageFor("draft_1"), null, "nothing that could be sent again is offered");
					}
					for (let index = 0; status && index < s.requests.length; index += 1)
						if (!s.requests[index].answered) await s.answer(s.requests[index], status);
					await s.tick(2_000);
					await turn();
					assert.ok(message.left, "the request left");
					if (closes === "after the request") await a.close();
					else if (closes === "never") await a.show(null);
					assert.equal(leavingAsks(), true);
					const asked = s.requests.length;
					let back;
					await act(async () => (back = end(message)));
					if (closes === "never" && answer !== "accepted") {
						assert.equal(back, true);
						assert.equal(message.later().payload.subject, LATER, "the composer gets these words back");
						assert.deepEqual(all(), []);
						return;
					}
					assert.deepEqual(all(), [{ words: LATER, draftId: "draft_1", ...expected }]);
					assert.equal(leavingAsks(), true);
					assert.equal(s.requests.length, asked, "nothing more goes to the draft that was sent");
				});
			}

test("a message sent as it was at the click leaves nothing behind, also with a file less by then", async (t) => {
	const s = server(t);
	for (const files of [[], [{ id: "a", file: new File(["a"], "a.txt") }]]) {
		const a = s.composer();
		await a.show("LAST", { files });
		const message = await a.clickSend();
		await a.show("LAST", { files: [] });
		await a.close();
		await s.tick(2_000);
		await act(async () => message.over());
		assert.deepEqual(all(), []);
	}
});

/** Send while one file uploads, and a second one added straight away: the message, and the composer that shows both. */
async function sentWithASecondFile(t) {
	const s = server(t);
	const [one, two] = ["one", "two"].map((id) => ({ id, file: new File([id], `${id}.txt`) }));
	const a = s.composer();
	await a.open("draft_1");
	await a.type("LAST", { files: [one] });
	await s.answer(s.requests[0]);
	assert.match(s.requests[1].url, /attachments$/, "the first file is on its way");
	const message = await a.clickSend();
	await a.type("LAST", { files: [one, two] });
	return { s, a, one, two, message };
}

/** The first upload is answered, then the save that follows it and, with `stored`, the second upload. */
async function answerUploads({ s, message }, stored) {
	await s.answer(s.requests[1], 200, { attachments: [{ id: "row_one", filename: "one.txt", size: 3 }] });
	if (stored) {
		await s.answer(s.requests[2]);
		assert.match(s.requests[3].url, /attachments$/, "the second file is on its way");
		assert.equal(message.left, undefined, "and the request waits for it");
		await s.answer(s.requests[3], 200, { attachments: [{ id: "row_two", filename: "two.txt", size: 3 }] });
	}
	await s.tick(2_000);
	await turn();
	assert.deepEqual(message.left, { id: "draft_1", files: [] }, "the request left with the draft and its files");
}
const fileNames = () => kite.closedMessages().map(({ files }) => files.map(({ file }) => file.name));

for (const closes of [true, false])
	for (const [name, words, stored, expected] of [
		["stored before the request leaves is in the mail: nothing is kept", "LAST", true, []],
		["stored before the request leaves, with words after Send: the words are kept", LATER, true, [LATER]],
		["not stored in time is not in the mail: it is kept", "LAST", false, ["LAST"]],
	])
		test(`a second file added after Send, ${name} (${closes ? "closed" : "left open"})`, async (t) => {
			const { s, a, one, two, message } = await sentWithASecondFile(t);
			await a.show(words, { files: [one, two] });
			if (closes) await a.close();
			await answerUploads({ s, message }, stored);
			if (!closes) await a.show(null);
			await act(async () => message.over());
			assert.deepEqual(
				all(),
				expected.map((subject) => ({ words: subject, draftId: null, state: "later" })),
			);
			assert.deepEqual(
				fileNames(),
				expected.map(() => ["one.txt", "two.txt"]),
				"opened again it is whole",
			);
		});

for (const [notice, what, html, fields] of [
	[false, "a space more", '<p>Hi there, <b>Ann</b> <a href="https://x.nl/offer-2">at 15:30</a>&nbsp;</p>'],
	[false, "an empty line", '<p>Hi there, <b>Ann</b> <a href="https://x.nl/offer-2">at 15:30</a></p><p><br></p>'],
	[false, "a space more in the subject", undefined, { subject: "Meeting on 15:30 " }],
	[true, "there to here", '<p>Hi here, <b>Ann</b> <a href="https://x.nl/offer-2">at 15:30</a></p>'],
	[true, "15:30 to 5:30", '<p>Hi there, <b>Ann</b> <a href="https://x.nl/offer-2">at 5:30</a></p>'],
	[true, "a shorter link address", '<p>Hi there, <b>Ann</b> <a href="https://x.nl/offer">at 15:30</a></p>'],
	[true, "words taken away", '<p>Hi <b>Ann</b> <a href="https://x.nl/offer-2">at 15:30</a></p>'],
	[true, "a word more", '<p>Hi there, <b>Ann</b> <a href="https://x.nl/offer-2">at 15:30</a> ok</p>'],
	[true, "bold taken away", '<p>Hi there, Ann <a href="https://x.nl/offer-2">at 15:30</a></p>'],
	[true, "15:30 to 5:30 in the subject", undefined, { subject: "Meeting on 5:30" }],
	[true, "the subject taken away", undefined, { subject: "" }],
	[true, "a tag typed in the subject", undefined, { subject: "Meeting on 15:30<br>" }],
	[true, "an address taken away", undefined, { to: "b@x.nl" }],
	[true, "an address more", undefined, { to: "Ann <a@x.nl>, b@x.nl, c@x.nl" }],
	[true, "a shorter address", undefined, { to: "Ann <a@x.nl>, b@x.n" }],
	[true, "a hidden copy", undefined, { bcc: "c@x.nl" }],
])
	test(`changed after Send, ${what}: ${notice ? "the note comes" : "no note"}`, () => {
		const payload = {
			to: "Ann <a@x.nl>, b@x.nl",
			cc: "",
			bcc: "",
			subject: "Meeting on 15:30",
			html: '<p>Hi there, <b>Ann</b> <a href="https://x.nl/offer-2">at 15:30</a></p>',
		};
		const now = { payload: { ...payload, html: html ?? payload.html, ...fields }, attachments: [] };
		assert.equal(kite.changesWhatIsRead(now, { payload, attachments: [] }), notice);
	});

for (const [answer, end, expected] of [
	["sent, they are kept beside it", (m) => m.over(), { state: "later" }],
	["refused, they stay away", (m) => m.refused("Sending is off", null), { state: "Sending is off" }],
])
	test(`words taken away after Send: ${answer}`, async (t) => {
		const s = server(t);
		const a = s.composer();
		await a.show("LAST");
		const message = await a.clickSend();
		await a.show("LA");
		await a.close();
		await s.tick(2_000);
		await act(async () => end(message));
		assert.deepEqual(all(), [{ words: "LA", draftId: null, ...expected }]);
	});

test("the pictures of a file removed during the send are not taken for something written after it", async (t) => {
	server(t);
	const withPicture = { payload: { subject: "S", html: '<p>Hi<img src="cid:a"></p>' }, attachments: [] };
	const withoutIt = { payload: { subject: "S", html: "<p>Hi</p>" }, attachments: [] };
	const reactRoot = createRoot(document.createElement("div"));
	t.after(() => act(async () => reactRoot.unmount()));
	let sending;
	const Form = () => ((sending = kite.useSendingMessage()), null);
	await act(async () => reactRoot.render(createElement(Form)));
	const describe = (snapshot, id) =>
		kite.closedMessageOf(snapshot, id, { account: null, attachments: [], agent: null });
	const message = sending.beginSending(withPicture, describe, "draft_1");
	message.goneOn(withoutIt);
	message.strip((html) => html.replace(/<img[^>]*>/, ""));
	assert.equal(message.later(), null);
	await act(async () => message.over());
	assert.deepEqual(all(), []);
});

test("a file removed late in the send is no loss, with its picture; a picture added is", () => {
	const holding = (html) => ({ payload: { subject: "S", html }, attachments: [] });
	const sent = holding('<p>Hi<img src="cid:a"></p>');
	assert.equal(kite.holdsMore(holding("<p>Hi</p>"), sent), false);
	assert.equal(kite.holdsMore(holding('<p>Hi<img src="cid:a"><img src="cid:b"></p>'), sent), true);
	assert.equal(kite.holdsMore(holding("<p>Hi you</p>"), sent), true);
});

test("emptied after Send and written anew before the request leaves, the new words are kept and not saved to that draft", async (t) => {
	const { s, a, message } = await sentWhileTheSaveHangs(t);
	await a.show(null);
	await a.show("Something else");
	await a.close();
	await s.tick(2_000);
	await act(async () => message.over());
	assert.deepEqual(all(), [{ words: "Something else", draftId: null, state: "later" }]);
	assert.equal(s.requests.length, 1);
});

test("opened again, the later words get a draft of their own, with the files this tab has, and name the others", async (t) => {
	const { s, a, message } = await sentWhileTheSaveHangs(t);
	const file = new File(["Agenda"], "agenda.txt", { type: "text/plain" });
	a.autosave().filesStored([{ id: "local", file }], [{ id: "mine", filename: "agenda.txt", size: 6 }]);
	a.state.storedFiles = [{ id: "forwarded", filename: "report.pdf", size: 9 }];
	await a.show(LATER);
	const extra = { id: "extra", file: new File(["b"], "b.txt") };
	await a.show(LATER, { files: [extra] });
	await a.close();
	await s.tick(2_000);
	await act(async () => message.over());
	const [kept] = kite.closedMessages();
	assert.deepEqual(
		kept.files.map((item) => item.file.name),
		["agenda.txt", "b.txt"],
	);
	assert.deepEqual(kept.draft.attachments, []);
	const b = s.composer(kept.lost);
	assert.equal(await b.open(null, kept), LATER);
	assert.match((await b.says())[0].message, /no longer exist.*: report\.pdf$/);
	await s.tick(900);
	assert.equal(s.asked().at(-1), `POST  ${LATER}`);
	assert.deepEqual(kite.closedMessages(), []);
});

test("closed while its review was asked for, what was written on stays with the draft, which is not sent", async (t) => {
	const { a, message } = await sentWhileTheSaveHangs(t);
	await a.show(LATER);
	await a.close();
	await act(async () => message.over("draft_1"));
	assert.deepEqual(all(), [{ words: LATER, draftId: "draft_1", state: "unsaved" }]);
});

test("a composer that has a refused message back shows what was written on, and otherwise what was sent", () => {
	const sent = { to: ["a@example.com"], cc: [], bcc: [], showCc: false, showBcc: true, threading: null };
	Object.assign(sent, { subject: "S", html: "<p>One</p>", quotedHtml: null });
	assert.equal(kite.backInComposer(sent, null), sent);
	const payload = {
		to: "a@example.com, b@example.com",
		cc: "c@example.com",
		bcc: "",
		subject: "S2",
		html: "<p>Two</p>",
	};
	const back = kite.backInComposer(sent, { payload, attachments: [] });
	assert.deepEqual(back, {
		...sent,
		to: ["a@example.com", "b@example.com"],
		cc: ["c@example.com"],
		showCc: true,
		subject: "S2",
		html: "<p>Two</p>",
	});
});

/** Asks for the review of `draft_review`: the save is answered with `saved`, the read after it with `read`. */
async function reviewed(t, saved, read) {
	const s = server(t);
	const said = [];
	const steps = {
		autosave: { filesStored() {}, setOtherVersion: (version) => said.push(version), handBack: () => said.push("back") },
		stored() {},
		saved() {},
		missing: async () => {},
	};
	kite.draftSeen("draft_review", undefined);
	t.after(() => kite.draftSeen("draft_review", undefined));
	const payload = { subject: "Reviewed", from: "", to: "", cc: "", bcc: "", text: "", html: "" };
	const review = kite.requestAgentReview("draft_review", payload, [], null, steps).then(
		() => "opened",
		(error) => error.message,
	);
	await turn();
	await s.answer(s.requests[0], 200, { draft: { id: "draft_review", version: saved } });
	assert.equal(s.requests[1].headers.get("x-kite-read-primary"), "1");
	await s.answer(s.requests[1], 200, { draft: { id: "draft_review", version: read, agent: { revision: 2 } } });
	if (s.requests[2]) await s.answer(s.requests[2], 200, { approvalId: "p", snapshot: {} });
	return { s, said, review: await review };
}

test("another tab wrote between the save and the review: the two versions are asked about, and no review is made", async (t) => {
	const { s, said, review } = await reviewed(t, "aaaaaaaaaaaaaaaa", OTHER);
	assert.equal(review, "This draft was changed somewhere else");
	assert.deepEqual(said, [OTHER]);
	assert.equal(s.requests.length, 2, "no approval is asked for");
	await act(async () => void kite.deleteKnownDraft("draft_review"));
	assert.ok(!s.requests.at(-1).url.includes(OTHER), "it does not count as seen");
});

test("nobody wrote in between: the review opens", async (t) => {
	const { s, said, review } = await reviewed(t, "aaaaaaaaaaaaaaaa", "aaaaaaaaaaaaaaaa");
	assert.equal(review, "opened");
	assert.deepEqual(said, ["back"]);
	assert.equal(s.requests[2].url, "/api/agent/approvals");
});
