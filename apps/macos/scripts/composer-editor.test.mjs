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

// As kite_core::compose::editor::document writes it: JSON with <, > and & as \u escapes, so mail text cannot end the
// script element.
function initialJson(html) {
	return JSON.stringify(html).replace(/[<>&]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function composerEditor(html) {
	const posted = [];
	const dom = new JSDOM(
		`<div id="editor" contenteditable="true"></div><script type="application/json" id="initial">${initialJson(html)}</script>`,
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

test("mail in the draft is rebuilt from the web's allowlist, never put in as HTML", () => {
	const cases = [
		["<div>Hi<script>window.ran = 1</script></div>", "<div>Hi</div>"],
		['<img src="x" onerror="window.ran = 1"><p>after</p>', "<p>after</p>"],
		[
			'<img src="https://img.example/a.png" onload="window.ran = 1" alt="a">',
			'<img src="https://img.example/a.png" alt="a">',
		],
		['<img src="http://img.example/a.png">', ""],
		['<img src="data:image/png;base64,AAAA">', '<img src="data:image/png;base64,AAAA">'],
		['<a href="javascript:window.ran=1">x</a>', "<a>x</a>"],
		[
			'<a href="https://kite.example/" onclick="x()">x</a>',
			'<a href="https://kite.example/" target="_blank" rel="noopener noreferrer">x</a>',
		],
		['<iframe srcdoc="<script>window.ran=1</script>">inside</iframe><svg><script>1</script></svg>ok', "ok"],
		["<custom-tag><b>kept</b></custom-tag>", "<b>kept</b>"],
		[
			'<p style="color: red; background-image: url(https://t.example/p); position: fixed">x</p>',
			'<p style="color: red;">x</p>',
		],
		['<span style="color: expression(alert(1))">x</span>', "<span>x</span>"],
		[
			'<div class="kite-quote" data-kite-quote="1"><div>q</div></div>',
			'<div class="kite-quote" data-kite-quote="1"><div>q</div></div>',
		],
		[
			'<div class="kite-quote" data-kite-quote="1"><div class="kite-quote" data-kite-quote="1">nested</div></div>',
			'<div class="kite-quote" data-kite-quote="1"><div>nested</div></div>',
		],
		['<div class="other" id="x" data-kite-signature="1">sig</div>', '<div data-kite-signature="1">sig</div>'],
		["<template><img src=x onerror=1></template><style>p{}</style><!-- c -->t", "t"],
		["</div><p>a &lt;b&gt;</p>", "<p>a &lt;b&gt;</p>"],
	];
	for (const [html, expected] of cases) {
		const { window } = composerEditor(html);
		assert.equal(window.document.getElementById("editor").innerHTML, expected, html);
		assert.equal(window.ran, undefined, html);
	}
});

test("pasted and dropped content goes in as plain text", () => {
	const { window } = composerEditor("");
	const editor = window.document.getElementById("editor");
	const inserted = [];
	window.document.execCommand = (command, _ui, value) => {
		inserted.push([command, value]);
		return true;
	};
	const data = { getData: (type) => (type === "text/plain" ? "plain words" : '<img src=x onerror="window.ran=1">') };
	const paste = new window.Event("paste", { cancelable: true });
	paste.clipboardData = data;
	editor.dispatchEvent(paste);
	const drop = new window.Event("drop", { cancelable: true });
	drop.dataTransfer = data;
	editor.dispatchEvent(drop);
	assert.ok(paste.defaultPrevented && drop.defaultPrevented);
	assert.deepEqual(inserted, [
		["insertText", "plain words"],
		["insertText", "plain words"],
	]);
});

test("the toolbar's link and block commands take only safe values", () => {
	const { window } = composerEditor("<div>x</div>");
	const ran = [];
	window.document.execCommand = (command, _ui, value) => {
		ran.push([command, value]);
		return true;
	};
	assert.equal(window.kite.exec("createLink", "javascript:alert(1)"), false);
	assert.equal(window.kite.exec("createLink", "data:text/html,x"), false);
	assert.equal(window.kite.exec("formatBlock", "script"), false);
	assert.equal(window.kite.exec("createLink", "https://kite.example/"), true);
	assert.equal(window.kite.exec("formatBlock", "blockquote"), true);
	assert.deepEqual(ran, [
		["createLink", "https://kite.example/"],
		["formatBlock", "blockquote"],
	]);
});
