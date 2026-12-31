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
			`export { closedMessageOf } from "./src/components/compose/closed-message-utils.ts";`,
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

const { createElement, act, useMemo } = await import("react");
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
			requests.push({ method: init.method, url, body, resolve, answered: false });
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
		composer() {
			const composer = composerOn(this);
			composers.push(composer);
			return composer;
		},
	};
}

function composerOn({ tick }) {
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
	let mounted = true;
	let shown = null;
	function Harness({ subject, files, ready }) {
		const snapshot = useMemo(
			() => (subject === null ? null : { payload: { subject }, attachments: files, storeAttachments: true }),
			[subject, files],
		);
		autosave = kite.useDraftAutosave(snapshot, setters, { ready, describe });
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
		/** What compose-form.tsx does between Send and the request; the draft it names. */
		async send() {
			let id;
			await act(async () => {
				const earlier = await autosave.leaveEarlier(state.files);
				autosave.cancelPendingSave();
				autosave.draftSaves.skip();
				await autosave.draftSaves.idle();
				id = autosave.draftSaves.draftId ?? earlier;
				autosave.draftSaves.reset(null);
			});
			await show(null);
			return id;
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
