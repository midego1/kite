import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = makeBundleDirectory("kite-draft-race-");
after(() => rmSync(outDir, { recursive: true, force: true }));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://mail.example.com/" });
for (const key of [
	"window",
	"document",
	"HTMLElement",
	"HTMLInputElement",
	"Element",
	"Node",
	"Event",
	"localStorage",
]) {
	globalThis[key] = key === "window" ? dom.window : dom.window[key];
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

await build({
	// One bundle, so a switch of account asks the very composer the hook registered with.
	stdin: {
		contents: [
			`export { useDraftAutosave } from "./src/components/compose/use-draft-autosave.ts";`,
			`export { closedMessages, dropClosedMessage } from "./src/components/compose/closed-message-store.ts";`,
			`export { closedMessageOf } from "./src/components/compose/closed-message-utils.ts";`,
			`export { leaveAccount } from "./src/lib/auth/tab-account.ts";`,
		].join("\n"),
		resolveDir: root,
		sourcefile: "draft-autosave-race-entry.js",
	},
	absWorkingDir: root,
	outfile: join(outDir, "autosave.mjs"),
	bundle: true,
	platform: "browser",
	format: "esm",
	external: ["react", "react/*"],
	alias: { "@": join(root, "src") },
	logLevel: "silent",
});

const { createElement, act, useMemo } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useDraftAutosave, leaveAccount, closedMessages, dropClosedMessage, closedMessageOf } = await import(
	pathToFileURL(join(outDir, "autosave.mjs")).href
);

/** Mounts the hook against a fetch whose requests stay open until the test answers them. */
function mountAutosave(t) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const container = document.createElement("div");
	document.body.appendChild(container);
	const reactRoot = createRoot(container);
	const fetchBefore = globalThis.fetch;
	let mounted = true;
	t.after(async () => {
		if (mounted) await act(async () => reactRoot.unmount());
		// A save left without an answer would keep this composer among those a later test's switch waits for.
		for (let index = 0; index < requests.length; index++)
			await act(async () => {
				requests[index].resolve(Response.json({}, { status: 500 }));
				await settle();
			});
		for (const message of closedMessages()) dropClosedMessage(message.key);
		globalThis.fetch = fetchBefore;
		container.remove();
	});
	const requests = [];
	globalThis.fetch = (url, init) =>
		new Promise((resolve) => {
			requests.push({ method: init.method, subject: JSON.parse(init.body).subject, resolve });
		});
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	const setters = {
		setDraftId() {},
		setAttachments() {},
		setStoredAttachments() {},
		reportError() {},
		setUnsaved() {},
	};
	let autosave;
	let paused = false;
	const describe = (snapshot, draftId) =>
		closedMessageOf(snapshot, draftId, {
			account: null,
			attachments: [],
			agent: null,
			scheduledAt: null,
		});
	function Harness({ subject }) {
		// Memoised as the composer's is: only other words make another snapshot.
		const snapshot = useMemo(() => ({ payload: { subject }, attachments: [], storeAttachments: false }), [subject]);
		autosave = useDraftAutosave(snapshot, setters, { paused, describe });
		return null;
	}
	return {
		/** What closed composers hold and have said is not saved. */
		lost: () =>
			closedMessages()
				.filter((message) => !message.saving)
				.map((message) => [message.draft.subject, message.draftId]),
		/** A stored draft was put into the composer. */
		markOpened: () => act(async () => autosave.markOpened()),
		/** The subjects of the requests sent so far, in order. */
		sent: () => requests.map((request) => request.subject),
		/** Shows `subject` in the composer without waiting for the debounce. */
		show: (subject) => act(async () => reactRoot.render(createElement(Harness, { subject }))),
		/** Shows `subject` in the composer and lets the debounce run out. */
		async type(subject) {
			await this.show(subject);
			await act(async () => {
				t.mock.timers.tick(900);
				await settle();
			});
		},
		async answer(index, status = 200) {
			await act(async () => {
				requests[index].resolve(Response.json({ draft: { id: "draft_1" } }, { status }));
				await settle();
			});
		},
		/** Tries to switch account; `saved` resolves to whether the draft holds everything. */
		async switchAccount() {
			const tried = {};
			await act(async () => {
				tried.saved = leaveAccount(async (saved) => saved);
				await settle();
			});
			return tried;
		},
		async review(subject) {
			paused = true;
			await this.show(subject);
		},
		cancelPendingSave: () => act(async () => autosave.cancelPendingSave()),
		async idle() {
			await act(async () => {
				t.mock.timers.tick(900);
				await settle();
			});
		},
		/** Saves everything now; it resolves once every save has finished, so it is not awaited. */
		flush: () => act(async () => void autosave.saveAll()),
		/** Pop out: `saved` is whether the new window may open the draft. */
		async saveAll() {
			const tried = {};
			await act(async () => {
				void autosave.saveAll().then((saved) => (tried.saved = saved));
				await settle();
			});
			return tried;
		},
		async close() {
			mounted = false;
			await act(async () => reactRoot.unmount());
			await act(async () => settle());
		},
	};
}

/** Saves A, then sends B and leaves it unanswered, the state the race needs. */
async function saveAThenSendB(t) {
	const composer = mountAutosave(t);
	await composer.type("A");
	await composer.answer(0);
	await composer.type("B");
	assert.deepEqual(composer.sent(), ["A", "B"]);
	return composer;
}

test("a revert made while a save is in flight is saved after it", async (t) => {
	const composer = await saveAThenSendB(t);
	await composer.type("A");
	assert.deepEqual(composer.sent(), ["A", "B"], "the revert waits in the queue behind B");
	await composer.answer(1);
	assert.deepEqual(composer.sent(), ["A", "B", "A"]);
	await composer.answer(2);
	await composer.idle();
	assert.deepEqual(composer.sent(), ["A", "B", "A"], "once the draft matches the composer nothing is saved again");
});

test("closing the composer before the revert's debounce ran still saves it", async (t) => {
	const composer = await saveAThenSendB(t);
	await composer.show("A");
	await composer.close();
	await composer.answer(1);
	assert.deepEqual(composer.sent(), ["A", "B", "A"]);
});

test("flush saves a revert made while a save is in flight", async (t) => {
	const composer = await saveAThenSendB(t);
	await composer.show("A");
	await composer.flush();
	await composer.answer(1);
	assert.deepEqual(composer.sent(), ["A", "B", "A"]);
});

for (const [name, failedBefore] of [
	["the retry of a failed save", true],
	["a save", false],
])
	test(`what is typed during ${name} is saved too before the draft counts as whole`, async (t) => {
		const composer = await saveAThenSendB(t);
		if (failedBefore) await composer.answer(1, 500);
		const tried = await composer.saveAll();
		await composer.show("C");
		await composer.answer(failedBefore ? 2 : 1);
		assert.equal(tried.saved, undefined, "the draft lacks C");
		assert.equal(composer.sent().at(-1), "C");
		await composer.answer(composer.sent().length - 1);
		assert.equal(tried.saved, true);
	});

test("equal content is saved again after a failed save", async (t) => {
	const composer = await saveAThenSendB(t);
	await composer.answer(1, 500);
	await composer.type("A");
	assert.deepEqual(composer.sent(), ["A", "B", "A"], "the draft may hold anything after the failure");
});

test("the same content shown again while its save is in flight is not queued twice", async (t) => {
	const composer = await saveAThenSendB(t);
	await composer.type("B");
	await composer.answer(1);
	await composer.idle();
	assert.deepEqual(composer.sent(), ["A", "B"]);
});

/** Types A, whose save the server fails. */
async function failedSave(t) {
	const composer = mountAutosave(t);
	await composer.type("A");
	await composer.answer(0, 500);
	return composer;
}

test("a new try to switch saves a draft again whose save failed", async (t) => {
	const composer = await failedSave(t);
	const first = await composer.switchAccount();
	assert.deepEqual(composer.sent(), ["A", "A"]);
	await composer.answer(1, 500);
	assert.equal(await first.saved, false);

	const second = await composer.switchAccount();
	await composer.answer(2);
	assert.equal(await second.saved, true);
	assert.deepEqual(composer.sent(), ["A", "A", "A"]);
	// Nothing to save any more.
	assert.equal(await (await composer.switchAccount()).saved, true);
	assert.equal(composer.sent().length, 3);
});

test("a switch saves what still waited once, not twice", async (t) => {
	const composer = mountAutosave(t);
	await composer.show("A");
	const tried = await composer.switchAccount();
	await composer.answer(0, 500);
	assert.equal(await tried.saved, false);
	assert.deepEqual(composer.sent(), ["A"]);
});

test("a switch saves nothing again while a send review is open", async (t) => {
	const composer = await failedSave(t);
	await composer.review("A");
	assert.equal(await (await composer.switchAccount()).saved, false);
	assert.deepEqual(composer.sent(), ["A"]);
});

test("a switch does not save a message again that was given up, sent or deleted", async (t) => {
	const composer = await failedSave(t);
	await composer.cancelPendingSave();
	assert.equal(await (await composer.switchAccount()).saved, false);
	assert.deepEqual(composer.sent(), ["A"]);
});

test("two tries that wait for the same failing save do not pass while its retry is out", async (t) => {
	const composer = mountAutosave(t);
	await composer.type("A");
	const first = await composer.switchAccount();
	const second = await composer.switchAccount();
	await composer.answer(0, 500);
	await composer.answer(1, 500);
	assert.deepEqual(composer.sent(), ["A", "A", "A"], "the second try waited for the first's retry, then tried itself");
	await composer.answer(2, 500);
	assert.equal(await first.saved, false);
	assert.equal(await second.saved, false);
});

test("closing just before a save that fails hands the last words over, after one more try", async (t) => {
	const composer = mountAutosave(t);
	await composer.type("A");
	await composer.answer(0);
	await composer.show("A and the last words");
	await composer.close();
	await composer.answer(1, 503);
	assert.deepEqual(composer.lost(), [["A and the last words", "draft_1"]]);
});

test("closing after a save that failed tries it once more, and hands over only when that fails too", async (t) => {
	for (const [status, lost] of [
		[200, []],
		[503, [["A", null]]],
	]) {
		const composer = mountAutosave(t);
		await composer.type("A");
		await composer.answer(0, 503);
		await composer.close();
		assert.deepEqual(composer.sent(), ["A", "A"]);
		await composer.answer(1, status);
		assert.deepEqual(composer.lost(), lost);
		for (const message of closedMessages()) dropClosedMessage(message.key);
		t.mock.timers.reset();
	}
});

test("nothing is handed over that was saved, or that was sent or deleted", async (t) => {
	const saved = mountAutosave(t);
	await saved.show("A");
	await saved.close();
	await saved.answer(0);
	assert.deepEqual(saved.lost(), []);
	t.mock.timers.reset();
	const sent = mountAutosave(t);
	await sent.type("A");
	await sent.answer(0, 503);
	await sent.cancelPendingSave();
	await sent.close();
	assert.deepEqual(sent.lost(), []);
});

test("a stored draft closed as it was opened is not said to be unsaved, and one changed is", async (t) => {
	for (const [typed, lost] of [
		[null, []],
		["Changed", [["Changed", null]]],
	]) {
		const composer = mountAutosave(t);
		await composer.show("");
		await composer.markOpened();
		await composer.show("As stored");
		if (typed) await composer.show(typed);
		await composer.close();
		await composer.answer(0, 503);
		assert.deepEqual(composer.lost(), lost);
		for (const message of closedMessages()) dropClosedMessage(message.key);
		t.mock.timers.reset();
	}
});
