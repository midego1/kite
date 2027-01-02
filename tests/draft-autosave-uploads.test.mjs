import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = makeBundleDirectory("kite-draft-uploads-");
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
	stdin: {
		contents: [
			`export { useDraftAutosave } from "./src/components/compose/use-draft-autosave.ts";`,
			`export { closedMessages, dropClosedMessage } from "./src/components/compose/closed-message-store.ts";`,
			`export { closedMessageOf } from "./src/components/compose/closed-message-utils.ts";`,
		].join("\n"),
		resolveDir: root,
		sourcefile: "draft-autosave-uploads-entry.js",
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

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useDraftAutosave, closedMessages, dropClosedMessage, closedMessageOf } = await import(
	pathToFileURL(join(outDir, "autosave.mjs")).href
);

async function autosaveUploads(t, failure) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const container = document.createElement("div");
	document.body.appendChild(container);
	const reactRoot = createRoot(container);
	const fetchBefore = globalThis.fetch;
	t.after(async () => {
		await act(async () => reactRoot.unmount());
		globalThis.fetch = fetchBefore;
		container.remove();
	});
	const file = { id: "local-file", file: new File(["Agenda"], "agenda.txt", { type: "text/plain" }) };
	const attachment = { id: "stored-file", filename: "agenda.txt", size: 6 };
	let attempts = 0;
	globalThis.fetch = async (url) => {
		if (url.endsWith("/attachments")) {
			attempts += 1;
			if (attempts === 1) {
				if (failure === "network") throw new TypeError("Failed to fetch");
				return Response.json({ error: "Upload failed" }, { status: failure });
			}
			return Response.json({ attachments: [attachment] });
		}
		return Response.json({ draft: { id: "draft_1" } });
	};
	const errors = [];
	let unsaved = null;
	const ids = [];
	let files = [file];
	let stored = [];
	let autosave;
	const setters = {
		setDraftId: (id) => ids.push(id),
		setAttachments: (update) => (files = update(files)),
		setStoredAttachments: (update) => (stored = update(stored)),
		reportError: (error) => errors.push(error),
		setUnsaved: (next) => (unsaved = typeof next === "function" ? next(unsaved) : next),
	};
	function Harness({ snapshot }) {
		autosave = useDraftAutosave(snapshot, setters);
		return null;
	}
	async function save(subject) {
		await act(async () => {
			reactRoot.render(
				createElement(Harness, { snapshot: { payload: { subject }, attachments: files, storeAttachments: true } }),
			);
		});
		await act(async () => {
			t.mock.timers.tick(900);
			await autosave.draftSaves.idle();
		});
	}
	await save("First edit");
	assert.equal(attempts, 1);
	// One that may work later stays on screen, with Try again; a refusal for good is said once.
	const said = [400, 413].includes(failure) ? errors : [unsaved];
	assert.equal(said.length, 1);
	assert.match(said[0].message, /Could not save the attachments/);
	assert.equal(errors.length + (unsaved ? 1 : 0), 1, "said in one place");
	assert.deepEqual(files, [file], "failed files remain available for sending");
	assert.deepEqual(stored, []);
	await save("Later edit");
	assert.equal(unsaved, null, "nothing is left to try again");
	return { attempts, files, stored, ids, storedUploads: autosave.storedUploads, attachment };
}

for (const failure of ["network", 408, 429, 503]) {
	test(`a later autosave retries attachments after ${failure}`, async (t) => {
		const result = await autosaveUploads(t, failure);
		assert.equal(result.attempts, 2);
		assert.deepEqual(result.files, []);
		assert.deepEqual(result.stored, [result.attachment]);
		assert.deepEqual(result.ids, ["draft_1"]);
		assert.equal(result.storedUploads.has("local-file"), true);
	});
}

for (const status of [400, 413]) {
	test(`a later autosave does not retry files refused with ${status}`, async (t) => {
		const result = await autosaveUploads(t, status);
		assert.equal(result.attempts, 1);
		assert.equal(result.files.length, 1);
		assert.deepEqual(result.stored, []);
		assert.equal(result.storedUploads.size, 0);
	});
}

test("a file stored after the composer closed is not handed over as one still to store", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const reactRoot = createRoot(document.createElement("div"));
	const fetchBefore = globalThis.fetch;
	t.after(() => (globalThis.fetch = fetchBefore));
	const file = { id: "local-file", file: new File(["Agenda"], "agenda.txt", { type: "text/plain" }) };
	const row = { id: "stored-file", filename: "agenda.txt", size: 6 };
	let storeFile;
	let texts = 0;
	globalThis.fetch = (url) => {
		if (url.endsWith("/attachments")) return new Promise((resolve) => (storeFile = resolve));
		// The first save works, every later one fails.
		texts += 1;
		return Promise.resolve(
			texts === 1 ? Response.json({ draft: { id: "draft_1" } }) : Response.json({}, { status: 503 }),
		);
	};
	const nothing = () => {};
	const setters = {
		setDraftId: nothing,
		setAttachments: nothing,
		setStoredAttachments: nothing,
		reportError: nothing,
		setUnsaved: nothing,
	};
	t.after(() => closedMessages().forEach((message) => dropClosedMessage(message.key)));
	const describe = (snapshot, draftId, rows) => ({
		...closedMessageOf(snapshot, draftId, { account: null, attachments: rows, agent: null, scheduledAt: null }),
		unstored: snapshot.attachments,
	});
	let autosave;
	function Harness({ subject }) {
		autosave = useDraftAutosave({ payload: { subject }, attachments: [file], storeAttachments: true }, setters, {
			describe,
		});
		return null;
	}
	const settle = () => act(() => new Promise((resolve) => setImmediate(resolve)));
	await act(async () => reactRoot.render(createElement(Harness, { subject: "First" })));
	await act(async () => t.mock.timers.tick(900));
	await settle();
	await act(async () => reactRoot.render(createElement(Harness, { subject: "Last words" })));
	await act(async () => reactRoot.unmount());
	await act(async () => storeFile(Response.json({ attachments: [row] })));
	await settle();
	await settle();
	assert.equal(closedMessages().length, 1);
	const [kept] = closedMessages();
	assert.equal(kept.saving, false);
	assert.equal(kept.draft.subject, "Last words");
	assert.deepEqual(kept.unstored, []);
	assert.equal(kept.draftId, "draft_1");
	assert.deepEqual(kept.draft.attachments, [row]);
});

const stored = () => Response.json({ draft: { id: "draft_1" } });

/** A composer whose text is saved as it is typed; `state.answer` is what the server says to the next saves. */
function typing(t) {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const reactRoot = createRoot(document.createElement("div"));
	const fetchBefore = globalThis.fetch;
	t.after(async () => {
		await act(async () => reactRoot.unmount());
		globalThis.fetch = fetchBefore;
	});
	const state = { answer: stored, unsaved: null, errors: [] };
	globalThis.fetch = async () => state.answer();
	const setters = {
		setDraftId: () => {},
		setAttachments: () => {},
		setStoredAttachments: () => {},
		reportError: (error) => state.errors.push(error),
		setUnsaved: (next) => (state.unsaved = typeof next === "function" ? next(state.unsaved) : next),
	};
	let autosave;
	function Harness({ snapshot }) {
		autosave = useDraftAutosave(snapshot, setters);
		return null;
	}
	async function type(html) {
		await act(async () => {
			const snapshot = { payload: { html }, attachments: [], storeAttachments: false };
			reactRoot.render(createElement(Harness, { snapshot }));
		});
		await act(async () => {
			t.mock.timers.tick(900);
			await autosave.draftSaves.idle();
		});
	}
	return { state, type };
}

test("a draft too large to save says so until a save works, whatever else goes wrong meanwhile", async (t) => {
	const { state, type } = typing(t);
	const tooLarge = () => Response.json({ error: "Invalid draft request" }, { status: 413 });
	await type("short");
	assert.equal(state.unsaved, null);

	state.answer = tooLarge;
	await type("long");
	assert.match(state.unsaved.message, /too large to save.*only in this window/);
	await type("longer");
	assert.match(state.unsaved.message, /too large to save/);
	// Another failure stores nothing either, so the message stays.
	state.answer = () => Response.json({ error: "Try later" }, { status: 503 });
	await type("longer still");
	state.answer = () => Promise.reject(new TypeError("Failed to fetch"));
	await type("and longer");
	assert.match(state.unsaved.message, /too large to save/);

	// Back to what was stored before: that too is saved, and only that ends the message.
	state.answer = stored;
	await type("short");
	assert.equal(state.unsaved, null);
	assert.deepEqual(state.errors, []);
});

for (const [name, answer] of [
	["the server answers 503", () => Response.json({ error: "Try later" }, { status: 503 })],
	["the server answers 500", () => new Response("no", { status: 500 })],
	["there is no connection", () => Promise.reject(new TypeError("Failed to fetch"))],
])
	test(`changes that are not saved because ${name} are said so, with a try again, until a save works`, async (t) => {
		const { state, type } = typing(t);
		await type("first");
		assert.equal(state.unsaved, null);
		state.answer = answer;
		await type("second");
		assert.match(state.unsaved.message, /latest changes are not saved.*only in this window/);
		assert.equal(state.unsaved.again, true);
		state.answer = stored;
		await type("third");
		assert.equal(state.unsaved, null);
	});
