import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

/** The files an HTML body shows by `cid:` (issue #673): src/lib/email/cid-reference-utils.ts and cid-url-utils.ts. */
const { shownContentIds, cidAddress, cidUrlIds } = await bundleModules("kite-cid-reference-", [
	["shownContentIds", "src/lib/email/cid-reference-utils.ts"],
	["cidAddress, cidUrlIds", "src/lib/email/cid-url-utils.ts"],
]);

const ids = (html) => [...shownContentIds(html)].sort();

test("what loads a file counts, whole and decoded", () => {
	for (const [name, html, expected] of [
		["an image", '<img src="cid:logo@kite">', ["logo@kite"]],
		["the whole reference", '<img src="cid:12">', ["12"]],
		["percent-encoded, as written and decoded", '<img src="cid:logo%40kite">', ["logo%40kite", "logo@kite"]],
		["a bad percent sign", '<img src="cid:100%">', ["100%"]],
		["a good escape next to a bad one", '<img src="cid:a%40b%">', ["a%40b%", "a@b%"]],
		["an escape that is no UTF-8", '<img src="cid:%FF">', ["%FF"]],
		["the scheme in capitals", "<IMG SRC='CID:Logo'>", ["Logo"]],
		["an entity", '<img src="cid:a&amp;b">', ["a&b"]],
		["unquoted, and spaces around", '<img src=cid:x><img src=" cid:y ">', ["x", "y"]],
		["an image input and a poster", '<input type="image" src="cid:a"><video poster="cid:b">', ["a", "b"]],
		["a background", '<table background="cid:bg"></table>', ["bg"]],
		["a style attribute", '<div style="background:url(&quot;cid:s&quot;)"></div>', ["s"]],
		["a style element", "<style>a{background:URL( 'CID:t' )}b{background:url(cid:u)}</style>", ["t", "u"]],
	]) {
		assert.deepEqual(ids(html), expected, name);
	}
});

test("a link, text, a comment and a script show nothing", () => {
	for (const html of [
		'<a href="cid:doc">report</a>',
		'<area href="cid:doc">',
		"see cid:doc and url(cid:doc)",
		'<!-- <img src="cid:doc"> -->',
		'<textarea><img src="cid:doc"></textarea>',
		'<script src="cid:doc"></script>',
		'<img alt="cid:doc" data-src="cid:doc">',
		'<img src="https://example.com/cid:doc">',
		"",
	]) {
		assert.deepEqual(ids(html), [], html);
	}
});

test("large hostile bodies are read in one pass", () => {
	const started = performance.now();
	for (const html of [
		"<b>".repeat(300_000) + "</i>".repeat(300_000),
		`<img ${"src=a ".repeat(200_000)}>`,
		`<style>${"url(".repeat(200_000)}</style>`,
		`<style>url(${" ".repeat(1_000_000)}x</style>`,
		`<style>${'url("cid:'.repeat(100_000)}</style>`,
		`<img src="cid:${"%4".repeat(400_000)}">`,
		`<img src="cid:${"%40".repeat(300_000)}${" ".repeat(300_000)}x">`,
		"<".repeat(1_000_000),
		"&".repeat(1_000_000),
	]) {
		shownContentIds(html);
	}
	// Each of these takes minutes when the work grows with the square of the size.
	assert.ok(performance.now() - started < 20_000);
});

test("a cid: URL is written as an address that names the same file, and stays as it is from then on", () => {
	for (const [value, address] of [
		["cid:logo@kite", "cid:logo@kite"],
		["CID:100%", "CID:100%"],
		[" cid:my plan.png\n", "cid:my%20plan.png"],
		["c\tid:a\u00a0b", "cid:a%C2%A0b"],
		["cid:100% a%40b%FF c", "cid:100%25%20a%40b%25FF%20c"],
		["cid:a%40b c", "cid:a%40b%20c"],
		["cid:<a'b\">", "cid:%3Ca%27b%22%3E"],
	]) {
		assert.equal(cidAddress(value), address, value);
		assert.equal(cidAddress(address), address, value);
		// What the value could mean once decoded, the address can mean too.
		assert.ok(cidUrlIds(address).includes(cidUrlIds(value).at(-1)), value);
	}
});

test("any other URL has no cid: address, nor has a cid: that names nothing", () => {
	for (const value of ["", "https://example.com/a.png", "xcid:a", "cid%3Aa", "cid:", " cid: \n"])
		assert.equal(cidAddress(value), null, JSON.stringify(value));
});
