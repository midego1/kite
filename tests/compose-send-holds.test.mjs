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
			export { releasingHold } from "./src/components/compose/use-send-holds-utils.ts";`,
		resolveDir: root,
		sourcefile: "send-holds-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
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
const { useSendHolds, releasingHold } = await import(pathToFileURL(join(directory, "entry.mjs")).href);

const WAITING = "Sending first. The new message opens if the send goes through.";
const NEW_MESSAGE = { draftId: null };

/** Mounts the hook and returns it, with the requests it opened and the notices it showed. */
async function mountHolds(t) {
	const dom = new JSDOM("<div id='root'></div>");
	const previous = new Map();
	for (const [key, value] of Object.entries({
		window: dom.window,
		document: dom.window.document,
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
	await act(async () => reactRoot.render(createElement(Probe)));
	t.after(async () => {
		await act(async () => reactRoot.unmount());
		dom.window.close();
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete globalThis[key];
		}
	});
	return { ...holds, opened, toasts: globalThis.__toasts };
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
