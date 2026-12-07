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

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundleDirectory = makeBundleDirectory("kite-own-read-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));
await build({
	entryPoints: [join(root, "src/components/messages/use-own-read-state.ts")],
	outfile: join(bundleDirectory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	packages: "external",
	logLevel: "silent",
});
const { useOwnReadState } = await import(pathToFileURL(join(bundleDirectory, "entry.mjs")).href);

/** Mounts the hook for one row; `hand` gives it the list's next object for that row. */
async function mount(t, first) {
	const dom = new JSDOM("<div id='root'></div>");
	const previousGlobals = new Map();
	for (const [key, value] of Object.entries({
		window: dom.window,
		document: dom.window.document,
		IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		previousGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	let current;
	function Row({ row }) {
		current = useOwnReadState(row);
		return null;
	}
	const mounted = createRoot(dom.window.document.getElementById("root"));
	const hand = (row) => act(() => mounted.render(createElement(Row, { row })));
	await hand(first);
	t.after(async () => {
		await act(() => mounted.unmount());
		dom.window.close();
		for (const [key, previous] of previousGlobals) {
			if (previous) Object.defineProperty(globalThis, key, previous);
			else delete globalThis[key];
		}
	});
	return {
		hand,
		shown: () => current.read,
		change: async (read) => {
			let settle;
			await act(() => {
				settle = current.change({ read });
			});
			return (landed) => act(() => settle(landed));
		},
	};
}

const unread = () => ({ read: false });

test("a row opened here looks unread again when the list hands it a new unread row", async (t) => {
	const row = await mount(t, unread());
	const settle = await row.change(true);
	await settle(true);
	assert.equal(row.shown(), true);
	// Marked unread elsewhere: the value is the same as the list's old one, only the object is new.
	await row.hand(unread());
	assert.equal(row.shown(), false);
});

test("a refresh answered before the change landed does not undo it", async (t) => {
	const row = await mount(t, unread());
	const settle = await row.change(true);
	await row.hand(unread());
	assert.equal(row.shown(), true);
	await settle(true);
	assert.equal(row.shown(), true);
	await row.hand(unread());
	assert.equal(row.shown(), false);
});

test("a failed change puts the earlier value back", async (t) => {
	const row = await mount(t, unread());
	const settle = await row.change(true);
	await settle(false);
	assert.equal(row.shown(), false);
});

test("a failure that arrives after a later change leaves that change alone", async (t) => {
	const row = await mount(t, { read: true });
	// Marked unread, then again while the first request is still out: the second one lands, the first one fails.
	const first = await row.change(false);
	await row.hand({ read: true });
	const second = await row.change(false);
	await second(true);
	await first(false);
	assert.equal(row.shown(), false);
});
