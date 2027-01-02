import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

// The "Database updated" notice waits while the pointer is on it, with the events a browser really sends.
const dom = new JSDOM("<div id='root'></div>", {
	url: "https://mail.example.com/inbox",
	// In a hidden tab the notice waits anyway.
	pretendToBeVisual: true,
});
for (const [key, value] of Object.entries({
	window: dom.window,
	document: dom.window.document,
	HTMLElement: dom.window.HTMLElement,
	Node: dom.window.Node,
	localStorage: dom.window.localStorage,
	IS_REACT_ACT_ENVIRONMENT: true,
}))
	Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = makeBundleDirectory("kite-applied-notice-");
after(() => {
	rmSync(directory, { recursive: true, force: true });
	dom.window.close();
});
await build({
	entryPoints: [join(root, "src/components/migrations-applied-notice.tsx")],
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	jsx: "automatic",
	packages: "external",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
});
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { AppliedNotice } = await import(pathToFileURL(join(directory, "entry.mjs")).href);

/** The notice in a pane, on a clock of the test's. */
async function mountNotice(t) {
	let now = 0;
	const timers = new Map();
	const before = [window.setTimeout, window.clearTimeout];
	window.setTimeout = (run, ms) => {
		const id = timers.size + 1;
		timers.set(id, { run, at: now + ms });
		return id;
	};
	window.clearTimeout = (id) => timers.delete(id) && timers.set(id, { run() {}, at: Infinity });
	t.mock.method(Date, "now", () => now);
	const reactRoot = createRoot(document.getElementById("root"));
	t.after(async () => {
		await act(async () => reactRoot.unmount());
		[window.setTimeout, window.clearTimeout] = before;
	});
	const notice = createElement(AppliedNotice, { summary: "2 updates applied.", onDismiss() {} });
	await act(async () => reactRoot.render(createElement("div", { id: "pane" }, notice)));
	const section = document.querySelector("section");
	const send = (type, target, relatedTarget) =>
		act(async () => target.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, relatedTarget })));
	return {
		pane: document.getElementById("pane"),
		section,
		words: section.querySelector("p"),
		button: section.querySelector("button"),
		send,
		/** A pointer that goes from one element to another; null is outside the window, or a finger that is lifted. */
		async move(from, to) {
			if (from) await send("pointerout", from, to);
			if (to) await send("pointerover", to, from);
		},
		async pass(ms) {
			now += ms;
			await act(async () => {
				for (const timer of timers.values())
					if (timer.at <= now) {
						timer.at = Infinity;
						timer.run();
					}
			});
			return section.dataset.appliedNotice;
		},
	};
}

test("a notice that appears under a resting pointer waits for it", async (t) => {
	const { pane, section, send, move, pass } = await mountNotice(t);
	// The card that was there is gone: the browser names what is left around it, and nothing says it was left.
	await send("pointerover", section, pane);
	assert.equal(await pass(30_000), "shown");
	await move(section, pane);
	assert.equal(await pass(7_900), "shown");
	assert.equal(await pass(200), "leaving");
});

test("moves and presses inside the notice neither let it go nor hold it twice", async (t) => {
	const { pane, section, words, button, send, move, pass } = await mountNotice(t);
	await pass(5_000);
	await move(pane, section);
	await move(section, words);
	await move(words, button);
	for (const type of ["pointerdown", "pointerup", "pointermove"]) await send(type, words);
	assert.equal(await pass(30_000), "shown");
	await move(button, pane);
	assert.equal(await pass(2_900), "shown", "the three seconds that were left");
	assert.equal(await pass(200), "leaving", "one leave is enough");
});

test("a finger that is lifted, or that starts to scroll, does not hold it for good", async (t) => {
	for (const end of ["pointerup", "pointercancel"])
		await t.test(end, async (t) => {
			const { words, send, move, pass } = await mountNotice(t);
			await move(null, words);
			await send("pointerdown", words);
			assert.equal(await pass(30_000), "shown", "while the finger is on it");
			await send(end, words);
			await move(words, null);
			assert.equal(await pass(8_100), "leaving");
		});
});
