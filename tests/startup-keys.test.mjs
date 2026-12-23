import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { bundleModules } from "./support/modules-bundle.mjs";

const { isHeldKey, holdStartupKeys } = await bundleModules("kite-startup-keys-", [
	["isHeldKey, holdStartupKeys", "src/components/startup-keys-utils.ts"],
]);

const key = (value, modifiers = {}) => ({ key: value, ctrlKey: false, metaKey: false, ...modifiers });

test("under the startup screen every key is held but typing in a field", () => {
	for (const value of ["#", "e", "j", "Escape", "Enter", "ArrowDown"]) assert.equal(isHeldKey(key(value), false), true);
	for (const value of ["#", "e", "j", "Enter", "Backspace"]) assert.equal(isHeldKey(key(value), true), false);
	// A field has Kite's keys too: Escape, and the chords (the palette, Send).
	assert.equal(isHeldKey(key("Escape"), true), true);
	assert.equal(isHeldKey(key("k", { metaKey: true }), true), true);
	assert.equal(isHeldKey(key("Enter", { ctrlKey: true }), true), true);
});

/** A page under the screen, with a listener on every way a key is heard. */
function page(t) {
	const dom = new JSDOM(`
		<div id="page"><button id="hidden">Delete</button><input id="field" /></div>
		<div data-loading-overlay><button id="screen">Try again</button></div>
	`);
	const previous = new Map();
	for (const name of ["window", "document", "HTMLElement"]) {
		previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		const value = name === "window" ? dom.window : dom.window[name];
		Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
	}
	t.after(() => {
		for (const [name, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
		}
		dom.window.close();
	});
	const release = holdStartupKeys(dom.window);
	const heard = [];
	const { document } = dom.window;
	dom.window.addEventListener("keydown", () => heard.push("window capture"), true);
	dom.window.addEventListener("keydown", () => heard.push("window"));
	document.addEventListener("keydown", () => heard.push("document capture"), true);
	const press = (id, value, type = "keydown") => {
		heard.length = 0;
		const target = id ? document.getElementById(id) : document.body;
		const event = new dom.window.KeyboardEvent(type, { key: value, bubbles: true, cancelable: true });
		target.dispatchEvent(event);
		return { heard: heard.length, cancelled: event.defaultPrevented };
	};
	return { press, release };
}

test("no listener gets a key while it is held, and the browser's own keys keep their default", (t) => {
	const { press, release } = page(t);
	for (const value of ["#", "Escape", "Tab", "F5"])
		assert.deepEqual(press(null, value), { heard: 0, cancelled: false }, value);
	assert.deepEqual(press("field", "a"), { heard: 3, cancelled: false });
	assert.deepEqual(press("field", "Escape"), { heard: 0, cancelled: false });
	release();
	assert.deepEqual(press(null, "#"), { heard: 3, cancelled: false });
});

test("Enter and Space do not press a control the screen hides", (t) => {
	const { press, release } = page(t);
	for (const value of ["Enter", " "]) {
		assert.equal(press("hidden", value).cancelled, true, value);
		assert.equal(press("hidden", value, "keyup").cancelled, true, value);
		assert.equal(press("screen", value).cancelled, false, value);
		assert.equal(press(null, value).cancelled, false, value);
		assert.equal(press("field", value).cancelled, false, value);
	}
	release();
	assert.equal(press("hidden", "Enter").cancelled, false);
});
