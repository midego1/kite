import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { bundleModules } from "./support/modules-bundle.mjs";

/**
 * The squeezed pictures of a table and the floor they get. What a mail looks like when drawn is measured in a real
 * browser (`e2e/134-inline-pictures.spec.ts`); here the layout is given: `data-drawn` is a picture's width with Kite's
 * `max-width`, `data-own` its width without it, `data-after` its width once any picture of the mail is held, and
 * `data-cell` the width of a cell that does not grow with it. The body's `data-scroll` is how far the mail scrolls
 * with a picture held.
 */
const { holdPictureWidths, UNCAPPED_ATTRIBUTE, buildEmailFrameDocument, buildPrintDocument } = await bundleModules(
	"kite-picture-width-",
	[
		["holdPictureWidths, UNCAPPED_ATTRIBUTE", "src/components/messages/picture-width-utils.ts"],
		["buildEmailFrameDocument", "src/components/messages/email-html-frame-utils.ts"],
		["buildPrintDocument", "src/components/messages/print/print-document-utils.ts"],
	],
);

function mail(html) {
	const { document } = new JSDOM(`<body>${html}</body>`).window;
	const root = document.documentElement;
	const uncapped = () => root.hasAttribute(UNCAPPED_ATTRIBUTE);
	const isHeld = (image) => image.style.minWidth.startsWith("min(");
	const page = { view: 720 };
	Object.defineProperty(root, "clientWidth", { get: () => page.view });
	Object.defineProperty(root, "scrollWidth", {
		get: () => (images.some(isHeld) ? Number(document.body.dataset.scroll ?? page.view) : page.view),
	});
	const seen = { passes: 0, uncappedReads: 0 };
	const setAttribute = root.setAttribute.bind(root);
	root.setAttribute = (name, value) => {
		seen.passes += 1;
		setAttribute(name, value);
	};
	const images = Array.from(document.images);
	for (const image of images) {
		const size = () => ({ drawn: image.dataset.drawn ?? "0", own: image.dataset.own ?? "120" });
		Object.defineProperty(image, "naturalWidth", { get: () => Number(image.dataset.natural ?? size().own) });
		Object.defineProperty(image, "width", {
			get: () => {
				const { drawn, own } = size();
				if (!uncapped()) {
					if (!images.some(isHeld)) return Number(drawn);
					return Number(image.dataset.after ?? (isHeld(image) ? own : drawn));
				}
				seen.uncappedReads += 1;
				// Nothing is written while the layout without the `max-width` is being read.
				assert.ok(!images.some(isHeld));
				return Number(own);
			},
		});
	}
	for (const cell of document.querySelectorAll("td"))
		Object.defineProperty(cell, "clientWidth", { value: Number(cell.dataset.cell ?? 2000) });
	const hold = () => {
		holdPictureWidths(images);
		assert.equal(uncapped(), false);
		return images.map((image) => image.style.minWidth);
	};
	return { document, page, images, seen, hold };
}

const floors = (html) => mail(html).hold();
const cells = (...contents) => `<table><tr>${contents.map((content) => `<td>${content}</td>`).join("")}</tr></table>`;
// A cell's own padding (1 px a side) and its table's spacing (2 px) come off unless the mail says otherwise.
const held = (width, parts = 1, around = 4) => `min(${width}px, calc((100vw - 24px) / ${parts} - ${around}px))`;

test("a squeezed picture is held at its width without the max-width, up to its cell's part of the view", () => {
	assert.deepEqual(floors(cells('<img width="120">', "Noor de Wit")), [held(120, 2)]);
	// Squeezed, not gone: the icon beside long text that was drawn 9 px wide.
	assert.deepEqual(floors(cells('<img data-drawn="9" data-own="32">', "Text")), [held(32, 2)]);
	// An empty spacer cell takes no part of the view.
	assert.deepEqual(floors(cells("&nbsp;", '<img data-own="600">', " ")), [held(600)]);
});

test("a picture drawn 48 px or wider is not measured again", () => {
	const page = mail(cells('<img width="800" data-drawn="200" data-own="800">', '<img data-drawn="48" data-own="90">'));
	assert.deepEqual(page.hold(), ["", ""]);
	assert.equal(page.seen.passes, 0);
});

test("a picture that is no wider without the max-width is left alone, and measured once", () => {
	const page = mail(cells('<img width="1" data-drawn="1" data-own="1">', '<img width="0" data-own="0">'));
	assert.deepEqual(page.hold(), ["", ""]);
	page.hold();
	assert.equal(page.seen.passes, 1);
});

test("a picture in a box its cell does not grow with stays in it", () => {
	const avatar = '<table><tr><td data-cell="32"><img data-drawn="32" data-own="800"></td><td>Noor</td></tr></table>';
	assert.deepEqual(floors(avatar), [""]);
});

test("the padding and spacing of the cells come off, through nested tables", () => {
	const padded = '<table><tr><td style="padding-left:20px;padding-right:20px"><img></td><td>a</td></tr></table>';
	assert.deepEqual(floors(padded), [held(120, 2, 42)]);
	const nested = cells(cells('<img data-own="90">', "Noor"), "Aside");
	assert.deepEqual(floors(nested), [held(90, 4, 6)]);
	const inside = `<table><tr><td style="padding-left:8px;padding-right:8px">${padded}</td><td>a</td></tr></table>`;
	assert.deepEqual(floors(inside), [held(120, 4, 51)]);
});

test("many pictures are measured in one pass, and all of it is read before anything is written", () => {
	const page = mail(cells(...Array(12).fill('<img data-own="24">')));
	assert.deepEqual(page.hold(), Array(12).fill(held(24, 12)));
	assert.equal(page.seen.passes, 1);
	assert.equal(page.seen.uncappedReads, 12);
});

test("a picture without a size waits for its load", () => {
	const page = mail(cells('<img data-natural="0" data-own="90">'));
	// Unloaded, its width without the max-width would be that of its alternative text.
	assert.deepEqual(page.hold(), [""]);
	assert.equal(page.seen.passes, 0);
	page.images[0].dataset.natural = "300";
	assert.deepEqual(page.hold(), [held(90)]);
});

test("a picture outside a table, with a minimum of its own, or inside too many tables is left alone", () => {
	assert.deepEqual(floors('<p><img width="120"></p>'), [""]);
	assert.deepEqual(floors(cells('<img width="120" style="min-width:10px">')), ["10px"]);
	const nest = (levels) => Array.from({ length: levels }).reduce((inner) => cells(inner), '<img width="120">');
	assert.deepEqual(floors(nest(20)), [held(120, 1, 80)]);
	assert.deepEqual(floors(nest(21)), [""]);
});

test("a mail with more than 500 squeezed pictures is left as it is", () => {
	const many = (count) => mail(cells(...Array(count).fill('<img data-own="24">')));
	assert.ok(
		many(500)
			.hold()
			.every((floor) => floor !== ""),
	);
	const page = many(501);
	assert.ok(page.hold().every((floor) => floor === ""));
	assert.equal(page.seen.passes, 0);
});

test("a mail whose cells span very many columns and rows is left as it is", () => {
	const spanning = (cells) =>
		mail(`<table><tr><td><img data-own="24"></td>${'<td colspan="1000" rowspan="2"></td>'.repeat(cells)}</tr></table>`);
	// Each of these spans 999 columns and one row more than its own.
	assert.notEqual(spanning(10).hold()[0], "");
	const page = spanning(11);
	assert.deepEqual(page.hold(), [""]);
	assert.equal(page.seen.passes, 0);
});

test("a spacer one pixel high is not held, which would draw it square", () => {
	assert.deepEqual(floors(cells('<img width="20" height="1">', "Text")), [""]);
});

test("the holds are taken back where the mail would scroll further, and not tried again on the same layout", () => {
	const page = mail(cells('<img data-own="600">', '<img data-own="24">'));
	page.document.body.dataset.scroll = "900";
	assert.deepEqual(page.hold(), ["", ""]);
	assert.deepEqual(page.hold(), ["", ""]);
	assert.equal(page.seen.passes, 1);
	// Another view width is another layout: the holds follow the view, so they are tried there.
	page.page.view = 1000;
	assert.deepEqual(page.hold(), [held(600, 2), held(24, 2)]);
});

test("the holds are taken back where they would take away another picture", () => {
	const beside = (drawn, after) =>
		floors(cells('<img data-own="90">', `<img data-drawn="${drawn}" data-own="${drawn}" data-after="${after}">`))[0];
	// Drawn 48 px or wider, it may lose about a third of its width.
	assert.equal(beside(100, 64), "");
	assert.notEqual(beside(100, 65), "");
	// Drawn 12 px or wider, half.
	assert.equal(beside(20, 9), "");
	assert.notEqual(beside(20, 10), "");
	// Narrower than that there was nothing to see.
	assert.notEqual(beside(8, 0), "");
});

test("a picture that arrives is judged with the holds taken off, and the sender's minimum stays", () => {
	const page = mail(cells('<img data-own="90">', '<img data-natural="0">', '<img width="120" style="min-width:10px">'));
	const [first] = page.hold();
	assert.notEqual(first, "");
	// Beside the first one held, the picture that now arrives would be drawn far smaller than without that hold.
	const late = page.images[1];
	Object.assign(late.dataset, { natural: "400", drawn: "400", own: "400", after: "100" });
	assert.deepEqual(page.hold(), ["", "", "10px"]);
});

test("the frame and print leave their max-width off while pictures are measured", () => {
	const off = `:where(:root:not([${UNCAPPED_ATTRIBUTE}]))`;
	const frame = buildEmailFrameDocument("<p>Hi</p>");
	assert.ok(frame.includes(`${off} img{max-width:100%}`));
	const print = buildPrintDocument({ title: "s", messages: [] });
	assert.ok(print.includes(`${off} .print-body img{max-width:100%}`));
	for (const html of [frame, print]) assert.equal(html.match(/img\{[^}]*max-width/g).length, 1);
});
