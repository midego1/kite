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

/** A page under the screen with the controls Enter and Space press, and the account notice above it. */
function controls(t) {
	const dom = new JSDOM(`
		<div id="page">
			<input id="checkbox" type="checkbox" /><input id="radio" type="radio" /><select id="select"></select>
			<button id="dropdown" role="combobox">Style</button><input id="search" role="combobox" />
			<input id="email" type="email" /><textarea id="text"></textarea><button id="hidden">Delete</button>
		</div>
		<dialog open><button id="notice">Go back</button></dialog>
		<div data-loading-overlay></div>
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
	let heard = 0;
	dom.window.addEventListener("keydown", () => (heard += 1));
	const send = (id, value, { type = "keydown", ...init } = {}) => {
		heard = 0;
		const { document } = dom.window;
		const target = id ? document.getElementById(id) : document.body;
		const event = new dom.window.KeyboardEvent(type, { key: value, bubbles: true, cancelable: true, ...init });
		target.dispatchEvent(event);
		return { heard, cancelled: event.defaultPrevented };
	};
	return { send, release };
}

test("a focused check box, select list or dropdown is not typing: Enter and Space do not reach it", (t) => {
	const { send, release } = controls(t);
	for (const id of ["checkbox", "radio", "select", "dropdown"])
		for (const value of ["Enter", " "]) {
			assert.deepEqual(send(id, value), { heard: 0, cancelled: true }, `${id} ${value}`);
			assert.equal(send(id, value, { type: "keyup" }).cancelled, true, `${id} ${value} up`);
		}
	// A closed dropdown picks by typing and opens on the arrows.
	for (const value of ["c", "ArrowDown"]) assert.equal(send("dropdown", value).heard, 0, value);
	// Fields that take text keep what is typed, a search field that is a combobox included.
	for (const id of ["search", "email", "text"]) assert.deepEqual(send(id, " "), { heard: 1, cancelled: false }, id);
	release();
	assert.deepEqual(send("dropdown", "Enter"), { heard: 1, cancelled: false });
});

test("the buttons of an open dialog above the screen can be pressed with Enter and Space", (t) => {
	const { send, release } = controls(t);
	for (const value of ["Enter", " "]) {
		assert.equal(send("notice", value).cancelled, false, value);
		assert.equal(send("hidden", value).cancelled, true, value);
	}
	release();
});

test("a key still down when the screen lifts does nothing until it is let go", (t) => {
	const { send, release } = controls(t);
	send(null, "#", { code: "Digit3" });
	send("hidden", "Enter", { code: "Enter" });
	release();
	// Its repeats, also once Shift was let go first and the same key reads as 3.
	assert.equal(send(null, "#", { code: "Digit3", repeat: true }).heard, 0);
	assert.equal(send(null, "3", { code: "Digit3", repeat: true }).heard, 0);
	assert.deepEqual(send("hidden", "Enter", { code: "Enter", repeat: true }), { heard: 0, cancelled: true });
	// Another key pressed meanwhile is the page's.
	assert.equal(send(null, "e", { code: "KeyE" }).heard, 1);
	assert.equal(send(null, "e", { code: "KeyE", repeat: true }).heard, 1);
	send(null, "3", { code: "Digit3", type: "keyup" });
	assert.equal(send(null, "#", { code: "Digit3" }).heard, 1);
	assert.equal(send(null, "#", { code: "Digit3", repeat: true }).heard, 1);
	// A release nobody heard (the window lost the focus): the next press is the page's.
	assert.equal(send("hidden", "Enter", { code: "Enter" }).heard, 1);
	assert.equal(send("hidden", "Enter", { code: "Enter", repeat: true }).heard, 1);
});

test("a key let go under the screen leaves nothing behind", (t) => {
	const { send, release } = controls(t);
	send(null, "e", { code: "KeyE" });
	send(null, "e", { code: "KeyE", type: "keyup" });
	release();
	assert.equal(send(null, "e", { code: "KeyE", repeat: true }).heard, 1);
});
