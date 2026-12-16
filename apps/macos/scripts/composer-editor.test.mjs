// The composer's editor script (apps/macos/resources/composer/editor.js) runs in the app's WKWebView; here it runs in
// jsdom, which has the DOM it uses. Its text/plain alternative ports the web composer's htmlToPlainText
// (src/components/compose/rich-text-utils.ts), so these are the web's answers. macos.yml runs it:
//
//   node --test apps/macos/scripts/composer-editor.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { JSDOM } from "jsdom";

const SCRIPT = readFileSync(new URL("../resources/composer/editor.js", import.meta.url), "utf8");

function composerEditor(html) {
	const posted = [];
	const dom = new JSDOM(
		`<div id="editor" contenteditable="true"></div><script type="application/json" id="initial">${JSON.stringify(html)}</script>`,
		{ runScripts: "outside-only" },
	);
	dom.window.webkit = { messageHandlers: { kite: { postMessage: (message) => posted.push(JSON.parse(message)) } } };
	dom.window.eval(SCRIPT);
	return { window: dom.window, posted };
}

test("the editor reads the draft in and says what it holds", () => {
	const { window, posted } = composerEditor("<div>Hi</div></div><p>after</p>");
	assert.equal(window.document.getElementById("editor").innerHTML, "<div>Hi</div><p>after</p>");
	assert.deepEqual(posted, [{ type: "ready", html: "<div>Hi</div><p>after</p>", text: "Hi\n\nafter" }]);
	window.kite.flush();
	assert.equal(posted.at(-1).type, "input");
	assert.equal(window.kite.exec("insertHTML", "<img src=x onerror=alert(1)>"), false, "only the toolbar's commands");
});

test("the editor hands a change over a moment after it, once", async () => {
	const { window, posted } = composerEditor("");
	const editor = window.document.getElementById("editor");
	editor.innerHTML = "<div>a</div>";
	editor.dispatchEvent(new window.InputEvent("input"));
	editor.innerHTML = "<div>ab</div>";
	editor.dispatchEvent(new window.InputEvent("input"));
	assert.equal(posted.length, 1, "not at once");
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.deepEqual(posted.slice(1), [{ type: "input", html: "<div>ab</div>", text: "ab" }]);
});

test("the editor gives the web composer's text/plain alternative", () => {
	const cases = [
		["<div>One</div><div>Two</div>", "One\n\nTwo"],
		["<p>A<br>B</p>", "A\nB"],
		["<ul><li>x</li><li>y</li></ul>", "- x\n- y"],
		["<ol><li>x</li><li>y<ol><li>z</li></ol></li></ol>", "1. x\n2. y\n  1. z"],
		['<a href="https://kite.example/a">read</a>', "read (https://kite.example/a)"],
		['<a href="https://kite.example">kite.example</a>', "kite.example"],
		['<a href="mailto:sam@sender.test">Sam</a>', "Sam"],
		["<blockquote><div>old</div><div>older</div></blockquote>", "> old\n>\n> older"],
		["<div>a   b</div><style>p{}</style><div><br></div><div><br></div><div><br></div><div>c</div>", "a b\n\nc"],
	];
	for (const [html, text] of cases) {
		const { window } = composerEditor(html);
		assert.equal(window.kite.text(), text, html);
	}
});
