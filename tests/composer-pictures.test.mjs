import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { bundleModules } from "./support/modules-bundle.mjs";

/**
 * A file that goes with a message being written is either shown in its text or listed under it. These are the rules
 * between the saved HTML (`cid:`), what the editor puts on screen and the attachment list.
 */
const {
	composerPictures,
	displayedPictureHtml,
	editorPictureHtml,
	picturesInText,
	removeGonePictures,
	withoutPicture,
	listedAttachments,
	createEmailHtmlSanitizer,
	splitStoredDraftHtml,
	joinQuotedHtml,
	resolveAutoDirections,
	linkifyOutgoingHtml,
} = await bundleModules(
	"kite-composer-pictures-",
	[
		[
			"composerPictures, displayedPictureHtml, editorPictureHtml, picturesInText, removeGonePictures, withoutPicture",
			"src/components/compose/composer-picture-utils.ts",
		],
		["listedAttachments", "src/components/compose/compose-attachment-utils.ts"],
		["createEmailHtmlSanitizer", "src/app/(dashboard)/inbox/[messageId]/email-html-sanitizer-utils.ts"],
		["splitStoredDraftHtml, joinQuotedHtml, resolveAutoDirections", "src/components/compose/rich-text-utils.ts"],
		["linkifyOutgoingHtml", "src/lib/email/linkify-dom-utils.ts"],
	],
	// A wide slice of the app: its gated utility files are covered by their own tests.
	{ sourcemap: false },
);

const { window } = new JSDOM("<!doctype html><body></body>", { url: "https://kite.example/inbox" });
globalThis.window = window;
for (const name of ["document", "Node", "NodeFilter", "Element", "HTMLElement", "DOMParser"])
	globalThis[name] = window[name];
const sanitize = createEmailHtmlSanitizer(window);

const file = (id, contentId, extra = {}) => ({
	id,
	filename: `${id}.png`,
	size: 100,
	type: "image/png",
	disposition: "inline",
	contentId,
	...extra,
});
const url = (id) => `/api/messages/draft/attachments/${id}?preview=1`;
const NONE = new Set();

/** What the composer lists under a text, by id. */
function listed(html, files, broken = NONE) {
	const pictures = composerPictures("draft", files);
	return listedAttachments(files, picturesInText(html, pictures, broken)).map(({ id }) => id);
}

function editor(html) {
	const element = window.document.createElement("div");
	element.innerHTML = html;
	return element;
}

test("a picture shows from the draft's own file and is saved by its Content-ID again", () => {
	const saved = '<div>Plan:</div><img src="cid:plan@studio" alt="Floor plan" width="320"><p>Noor</p>';
	const pictures = composerPictures("draft", [file("a", "plan@studio")]);
	const shown = displayedPictureHtml(saved, pictures);

	assert.ok(shown.includes(`<img src="${url("a")}" alt="Floor plan" width="320" data-kite-cid="cid:plan@studio">`));
	assert.equal(editorPictureHtml(editor(shown), pictures), saved);
	// A picture dragged to another place can come back with the address written in full and nothing else.
	const moved = editor(`<img src="https://kite.example${url("a")}">`);
	assert.equal(editorPictureHtml(moved, pictures), '<img src="cid:plan@studio">');
});

test("a Content-ID matches in capitals, percent-encoded and in angle brackets; the address is never the sender's", () => {
	const files = [file("a", "<Plan.One@Studio>"), file("b", "room two@studio")];
	const pictures = composerPictures("draft", files);
	const saved = '<img src="CID:Plan.One%40Studio"><img src="cid:room%20two@studio"><img src="cid:../../other">';
	const shown = editor(displayedPictureHtml(saved, pictures));

	assert.deepEqual(
		[...shown.querySelectorAll("img")].map((image) => image.getAttribute("src")),
		[url("a"), url("b"), ""],
	);
	// Saved by the file's own Content-ID, however the text wrote it.
	assert.equal(
		editorPictureHtml(shown, pictures),
		'<img src="cid:Plan.One@Studio"><img src="cid:room%20two@studio"><img src="cid:../../other">',
	);
	// Without a draft there is no address to show, and nothing is asked for.
	assert.equal(composerPictures(null, files), null);
	assert.match(displayedPictureHtml('<img src="cid:Plan.One@Studio">', null), /<img src="" data-kite-cid=/);
});

test("every file the text does not show is listed", () => {
	const plan = file("plan", "plan@x");
	const cases = [
		["no Content-ID", '<img src="cid:plan@x">', [plan, file("loose", null)], ["loose"]],
		["not named in the text", "<p>Hello</p>", [plan], ["plan"]],
		["named in another case", '<img src="cid:PLAN@x">', [plan], ["plan"]],
		["drawn without a width", '<img src="cid:plan@x" width="0">', [plan], ["plan"]],
		["one pixel", '<img src="cid:plan@x" width="1" height="1">', [plan], ["plan"]],
		["one pixel by style", '<img src="cid:plan@x" style="width:1px;height:1px">', [plan], ["plan"]],
		["one pixel high", '<img src="cid:plan@x" style="height:0.5px">', [plan], ["plan"]],
		["ten pixels", '<img src="cid:plan@x" width="10">', [plan], []],
		["a width in percent", '<img src="cid:plan@x" width="100%">', [plan], []],
		["hidden around it", '<div style="display:none"><img src="cid:plan@x"></div>', [plan], ["plan"]],
		["only linked to", '<a href="cid:plan@x">plan</a>', [plan], ["plan"]],
		["not a picture", '<img src="cid:doc@x">', [file("doc", "doc@x", { type: "application/pdf" })], ["doc"]],
		["two files, one Content-ID", '<img src="cid:plan@x">', [plan, file("twin", "plan@x")], ["twin"]],
		["attached as well as shown", '<img src="cid:plan@x">', [{ ...plan, disposition: "attachment" }], ["plan"]],
	];
	for (const [name, html, files, expected] of cases) assert.deepEqual(listed(html, files), expected, name);
	assert.deepEqual(listed('<img src="cid:plan@x">', [plan], new Set(["plan"])), ["plan"], "does not load");
});

test("a picture used twice is listed only once both are deleted", () => {
	const files = [file("logo", "logo@x")];
	const twice = '<img src="cid:logo@x"><p>and</p><img src="cid:logo@x">';

	assert.deepEqual(listed(twice, files), []);
	assert.deepEqual(listed('<img src="cid:logo@x">', files), []);
	assert.deepEqual(listed("<p>and</p>", files), ["logo"]);
});

test("removing a file takes its pictures out, and only its own", () => {
	const files = [file("plan", "plan@x"), file("twin", "plan@x"), file("logo", "logo@x")];
	const pictures = composerPictures("draft", files);
	const html = '<p>Hi</p><img src="cid:plan@x"><img src="cid:logo@x">';

	assert.equal(withoutPicture(html, pictures, "plan"), '<p>Hi</p><img src="cid:logo@x">');
	// The second file of a shared Content-ID shows nowhere, so removing it changes nothing.
	assert.equal(withoutPicture(html, pictures, "twin"), html);
	const untouched = "<p>Nothing<br/>here</p>";
	assert.equal(withoutPicture(untouched, pictures, "plan"), untouched);
});

test("a removed file's picture does not come back with undo, one another file answers stays", () => {
	const element = editor('<img src="" data-kite-cid="cid:plan@x"><img src="" data-kite-cid="cid:logo@x">');
	removeGonePictures(element, composerPictures("draft", [file("logo", "logo@x")]), new Set(["plan@x", "logo@x"]));

	assert.deepEqual(
		[...element.querySelectorAll("img")].map((image) => image.getAttribute("data-kite-cid")),
		["cid:logo@x"],
	);
});

test("a forwarded quote keeps naming its pictures, and the reader still drops unresolved ones", () => {
	const original = '<p>Plan</p><img src="cid:plan@x" alt="Plan"><img src="data:text/html,x">';

	assert.match(sanitize(original, { keepCid: true }), /<img src="cid:plan@x" alt="Plan"[^>]*>$/);
	assert.doesNotMatch(sanitize(original), /<img/);
});

/** Every `<img>` of some HTML as [name, value] pairs, to see exactly what came out. */
function images(html) {
	return [...editor(html).querySelectorAll("img")].map((image) =>
		[...image.attributes].map(({ name, value }) => [name, value]),
	);
}

/** An image as a browser holds it, with any text in either attribute. */
function held(reference, src) {
	const element = window.document.createElement("div");
	const image = element.appendChild(window.document.createElement("img"));
	if (reference !== null) image.setAttribute("data-kite-cid", reference);
	if (src !== null) image.setAttribute("src", src);
	return element;
}

const HOSTILE = [
	"javascript:alert(1)",
	"JaVaScRiPt:alert(1)",
	" java\tscript:alert(1)",
	"data:text/html,<script>alert(1)</script>",
	"data:image/svg+xml,<svg onload=alert(1)>",
	"https://tracker.example/pixel.png",
	"//tracker.example/pixel.png",
	"cid%3Aplan@x",
	"xcid:plan@x",
	'"><script>alert(1)</script>',
];

test("the way back writes nothing but a cid: address into src, whatever the page holds", () => {
	const pictures = composerPictures("draft", [file("a", "plan@x")]);
	for (const value of HOSTILE) {
		// In the editor's note: never written, so the image keeps the address it had; the note goes.
		for (const src of ["", url("a"), "cid:plan@x"]) {
			const expected = src === "" ? "" : "cid:plan@x";
			assert.deepEqual(
				images(editorPictureHtml(held(value, src), pictures)),
				[[["src", expected]]],
				`${value} / ${src}`,
			);
		}
		// In src, with a good note: the note's picture comes back.
		assert.deepEqual(images(editorPictureHtml(held("cid:plan@x", value), pictures)), [[["src", "cid:plan@x"]]], value);
	}
});

test("a reference no file answers is written back as it was, a file's own by the file's name for it", () => {
	const pictures = composerPictures("draft", [file("a", "Plan@x")]);
	const cases = [
		"cid:plan@x",
		"cid:%3CPlan@x%3E",
		"CID:other@elsewhere",
		"cid:plan@x(Logo)",
		"cid:javascript:alert(1)",
		"cid:%22%20onerror=%22x",
		"cid:../../api/messages/other",
	];
	for (const value of cases)
		// From the note and from src, with the draft's files and without (before they load, and Write with Kite).
		for (const element of [held(value, ""), held(null, value)])
			for (const files of [pictures, null]) {
				const clone = element.cloneNode(true);
				assert.deepEqual(images(editorPictureHtml(clone, files)), [[["src", value]]], value);
			}
	// A file of the draft is named by its own Content-ID; without the files only a plain address stays.
	for (const value of ["CID:Plan@x", "  cId:Plan@x\n", "c\tid:Plan@x", "cid:Plan%40x"]) {
		assert.deepEqual(images(editorPictureHtml(held(value, ""), pictures)), [[["src", "cid:Plan@x"]]], value);
		const plain = value === "CID:Plan@x" || value === "cid:Plan%40x";
		assert.deepEqual(images(editorPictureHtml(held(value, ""), null)), [plain ? [["src", value]] : []], value);
	}
	// Entities are the parser's to decode: the same rules then apply to what they spell.
	const spelled = '<img src="cid&#58;Plan&#64;x"><img data-kite-cid="&#106;avascript:alert(1)" src="">';
	assert.deepEqual(images(editorPictureHtml(editor(spelled), pictures)), [[["src", "cid:Plan@x"]], [["src", ""]]]);
});

/** Values no file answers that are not a `cid:` address from the first character to the last. */
const NOT_PLAIN = [
	" cid:x@y",
	"cid:x@y ",
	"\u00a0cid:x@y",
	"\ncid:x@y",
	"c\tid:x@y",
	"cid:x\r\ny",
	"cid:x y",
	"cid:x\u0001y",
	"cid:x\u0085y",
	"cid:",
	'cid:"><img src=x onerror=alert(1)>',
	" cid:javascript:alert(1)",
];
/** Quotes and angle brackets are written the way an address spells them, which names the same file. */
const SPELLED_OUT = [
	["cid:<Plan@x>", "cid:%3CPlan@x%3E"],
	["cid:<svg/onload=alert(1)>", "cid:%3Csvg/onload=alert(1)%3E"],
	["cid:x'onerror='alert(1)", "cid:x%27onerror=%27alert(1)"],
	['cid:"><script>', "cid:%22%3E%3Cscript%3E"],
];
/** Another address in front of or behind a `cid:` one. */
const OTHER_SCHEME = [
	"javascript:cid:x@y",
	"data:text/html,cid:x@y",
	"https://tracker.example/cid:x@y",
	"xcid:x@y",
	"\u0001cid:x@y",
];

/** Everything an image can be given, by opening a draft, saving it, sending it and previewing what is sent. */
function journey(html, pictures) {
	const opened = splitStoredDraftHtml(html, (quoted) => sanitize(quoted, { forOutgoing: true })).body;
	const shown = displayedPictureHtml(opened, pictures);
	const saved = editorPictureHtml(editor(shown), pictures);
	const sent = resolveAutoDirections(joinQuotedHtml(linkifyOutgoingHtml(saved), null));
	return { shown, saved, sent, previewed: displayedPictureHtml(sent, pictures) };
}

const sources = (html) => images(html).flatMap((attributes) => attributes.filter(([name]) => name === "src"));

test("only a cid: address without markup is ever written into src; anything else is left out", () => {
	const pictures = composerPictures("draft", [file("a", "plan@x")]);
	for (const value of NOT_PLAIN)
		for (const element of [held(value, ""), held(null, value), held(value, "https://tracker.example/p.png")])
			for (const files of [pictures, null])
				assert.deepEqual(images(editorPictureHtml(element.cloneNode(true), files)), [[]], JSON.stringify(value));
	for (const [value, written] of SPELLED_OUT)
		for (const element of [held(value, ""), held(null, value)])
			assert.deepEqual(images(editorPictureHtml(element, pictures)), [[["src", written]]], value);
	// From a stored draft, through the composer and out again.
	for (const value of [...NOT_PLAIN, ...OTHER_SCHEME]) {
		const image = held(null, value).innerHTML;
		for (const files of [pictures, null]) {
			const { shown, saved, sent, previewed } = journey(`<p>Hi</p>${image}`, files);
			for (const html of [shown, saved, sent, previewed])
				for (const [, src] of sources(html)) {
					// Only the sanitizer's own https: picture, which is not a `cid:` one, may be anything else.
					assert.ok(
						src === "" || /^cid:[^\s\p{Cc}"'<>]+$/iu.test(src) || src === value,
						`${JSON.stringify(value)}: ${src}`,
					);
					if (src === value) assert.match(value, /^https:/);
				}
		}
	}
	// The spellings other mail apps use stay as they are stored.
	for (const value of ["cid:PLAN@x", "cid:%3Cplan@x%3E", "cid:p.png", "cid:in@x", "cid:plan%40x", "cid:é@x"]) {
		const { saved, sent } = journey(`<p>Hi</p><img src="${value}">`, null);
		assert.deepEqual([sources(saved), sources(sent)], [[["src", value]], [["src", value]]], value);
	}
});

test("a forwarded mail, a reopened draft and the folded quote bring no note or script address of their own", () => {
	const hostile =
		'<img src="javascript:alert(1)"><img src="data:text/html,x">' +
		'<img src="https://tracker.example/p.png" data-kite-cid="cid:plan@x">' +
		'<img src="cid:plan@x" data-kite-cid="javascript:alert(1)" onerror="alert(1)">';
	const pictures = composerPictures("draft", [file("a", "plan@x")]);
	// A forward's quote (keepCid) and a draft as it is opened again (forOutgoing) are both sanitized first.
	for (const options of [{ keepCid: true }, { forOutgoing: true }]) {
		const clean = sanitize(hostile, options);
		assert.doesNotMatch(clean, /javascript:|data:text|data-kite-cid|onerror/);
		// The folded quote and the preview show the draft's own file or what was there, never the other way round.
		const sources = images(displayedPictureHtml(clean, pictures)).map((attributes) => new Map(attributes).get("src"));
		assert.deepEqual(sources, ["https://tracker.example/p.png", url("a")]);
		// Opened, shown, saved and opened again: the same text each time.
		const saved = editorPictureHtml(editor(displayedPictureHtml(clean, pictures)), pictures);
		assert.equal(editorPictureHtml(editor(displayedPictureHtml(saved, pictures)), pictures), saved);
		assert.match(saved, /src="cid:plan@x"/);
	}
});

test("a saved address finds the same file again, also for Content-IDs that differ only by percent encoding", () => {
	const files = [
		file("a", "plan%40x@studio"),
		file("b", "plan%2540x@studio"),
		file("c", "plan@x@studio"),
		file("d", "half%done@studio"),
	];
	const pictures = composerPictures("draft", files);
	const saved = '<img src="cid:plan%40x@studio"><img src="cid:plan%2540x@studio"><img src="cid:half%25done@studio">';
	const shown = displayedPictureHtml(saved, pictures);

	assert.deepEqual(
		images(shown).map((attributes) => new Map(attributes).get("src")),
		[url("a"), url("b"), url("d")],
	);
	assert.equal(editorPictureHtml(editor(shown), pictures), saved);
});

test("a Content-ID with an apostrophe is saved in a form the sanitizer keeps at the next opening", () => {
	const pictures = composerPictures("draft", [file("a", "noor's@x")]);
	let saved = '<img src="cid:noor%27s@x">';
	for (let opening = 0; opening < 2; opening += 1) {
		const shown = displayedPictureHtml(sanitize(saved, { forOutgoing: true }), pictures);
		saved = editorPictureHtml(editor(shown), pictures);
		assert.deepEqual(
			images(saved).map((attributes) => new Map(attributes).get("src")),
			["cid:noor%27s@x"],
		);
	}
});
