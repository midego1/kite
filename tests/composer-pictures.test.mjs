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
} = await bundleModules(
	"kite-composer-pictures-",
	[
		[
			"composerPictures, displayedPictureHtml, editorPictureHtml, picturesInText, removeGonePictures, withoutPicture",
			"src/components/compose/composer-picture-utils.ts",
		],
		["listedAttachments", "src/components/compose/compose-attachment-utils.ts"],
		["createEmailHtmlSanitizer", "src/app/(dashboard)/inbox/[messageId]/email-html-sanitizer-utils.ts"],
	],
	// A wide slice of the app: its gated utility files are covered by their own tests.
	{ sourcemap: false },
);

const { window } = new JSDOM("<!doctype html><body></body>", { url: "https://kite.example/inbox" });
globalThis.document = window.document;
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
	assert.equal(editorPictureHtml(shown, pictures), saved);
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
