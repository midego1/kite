import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { bundleModules } from "./support/modules-bundle.mjs";

/**
 * The floor a picture in a table gets so it is never squeezed to nothing. What it looks like when drawn is measured in
 * a real browser (`e2e/134-inline-pictures.spec.ts`); these are the values it is given.
 */
const { holdPictureWidths } = await bundleModules("kite-picture-width-", [
	["holdPictureWidths", "src/components/messages/picture-width-utils.ts"],
]);

/** The `min-width` each picture of `html` ends up with. `loaded` gives the pictures their own size, as a load does. */
function floors(html, loaded) {
	const { document } = new JSDOM(`<body>${html}</body>`).window;
	const images = Array.from(document.images);
	if (loaded) {
		for (const image of images) {
			Object.defineProperty(image, "naturalWidth", { value: loaded[0] });
			Object.defineProperty(image, "naturalHeight", { value: loaded[1] });
		}
	}
	holdPictureWidths(images);
	return images.map((image) => image.style.minWidth);
}

const cells = (...contents) => `<table><tr>${contents.map((content) => `<td>${content}</td>`).join("")}</tr></table>`;
/** A cell's room in a table of one filled column, and in one of `count`, with the browser's own padding. */
const whole = "calc(100vw - 24px - 1px - 1px - 2px)";
const part = (count) => `calc((100vw - 24px) * ${(1 / count).toFixed(4)} - 1px - 1px - 2px)`;

test("a picture in a cell is held at the width the sender gave it, up to what its column can count on", () => {
	assert.deepEqual(floors(cells('<img width="120">', "Noor de Wit")), [`min(120px, ${part(2)})`]);
	assert.deepEqual(floors(cells('<img width="120px">')), [`min(120px, ${whole})`]);
	// The style wins over the attribute, in whatever unit it is written (Outlook writes inches).
	assert.deepEqual(floors(cells('<img width="120" style="width:1.25in">')), [`min(1.25in, ${whole})`]);
	assert.deepEqual(floors(cells('<img width="120" style="max-width:50px">')), [`min(120px, 50px, ${whole})`]);
});

test("the mail's own padding and table width come off what a picture can count on", () => {
	const padded = '<table cellpadding="8"><tr><td><img width="300"></td><td style="padding:0 20px">a</td></tr></table>';
	assert.deepEqual(floors(padded), ["min(300px, calc((100vw - 24px) * 0.5000 - 8px - 8px - 2px))"]);
	const styled = '<table width="600"><tr><td style="padding:10px 30px"><img width="900"></td></tr></table>';
	assert.deepEqual(floors(styled), ["min(900px, calc(min(100vw - 24px, 600px) - 30px - 30px - 2px))"]);
});

test("a picture without a width gets its own once it has loaded", () => {
	assert.deepEqual(floors(cells("<img>")), [""]);
	assert.deepEqual(floors(cells("<img>"), [300, 100]), [`min(300px, ${whole})`]);
	// A height in the style decides the width; a height attribute does not, as `height:auto` wins over it.
	assert.deepEqual(floors(cells('<img style="height:50px">'), [300, 100]), [`min(calc(50px * 3), ${whole})`]);
	assert.deepEqual(floors(cells('<img height="50">'), [300, 100]), [`min(300px, ${whole})`]);
});

test("a percentage picture follows its column, and is held only when the column says how wide it is", () => {
	assert.deepEqual(floors(cells('<img width="100%">'), [1200, 300]), [""]);
	assert.deepEqual(floors('<table><tr><td width="90"><img style="width:100%"></td></tr></table>'), [
		`min(90px, ${whole})`,
	]);
	assert.deepEqual(floors('<table><tr><td width="120"><img style="width:50%"></td></tr></table>'), [
		`min(calc(120px * 0.5), ${whole})`,
	]);
});

test("the sender's largest width holds, also as a percentage", () => {
	const capped = (cell) => floors(`<table><tr><td ${cell}><img width="120" style="max-width:50%"></td></tr></table>`);
	assert.deepEqual(capped('width="200"'), [`min(120px, calc(200px * 0.5), ${whole})`]);
	assert.deepEqual(capped(""), [`min(120px, calc(120px * 0.5), ${whole})`]);
	// All of the column is no limit of its own.
	assert.deepEqual(floors(cells('<img width="120" style="max-width:100%">')), [`min(120px, ${whole})`]);
});

test("the columns of a table share the view, through nested tables, and empty columns do not count", () => {
	const three = floors(cells(...Array(3).fill('<img width="200">')));
	assert.deepEqual(three, Array(3).fill(`min(200px, ${part(3)})`));
	assert.deepEqual(floors(cells("&nbsp;", '<img width="600">', " ")), [`min(600px, ${whole})`]);
	const nested = cells(cells('<img width="120">', "Noor"), "Aside");
	assert.deepEqual(floors(nested), [
		"min(120px, calc(((100vw - 24px) * 0.5000 - 1px - 1px - 2px) * 0.5000 - 1px - 1px - 2px))",
	]);
	// One picture in each row but in another column: the columns stand side by side all the same.
	const diagonal = [0, 1, 2].map(
		(at) => `<tr>${[0, 1, 2].map((column) => `<td>${column === at ? '<img width="150">' : " "}</td>`).join("")}</tr>`,
	);
	assert.deepEqual(floors(`<table>${diagonal.join("")}</table>`), Array(3).fill(`min(150px, ${part(3)})`));
	// A cell over two of the columns claims both.
	const banner = '<table><tr><td colspan="2"><img width="600"></td></tr><tr><td>a</td><td>b</td></tr></table>';
	assert.deepEqual(floors(banner), [`min(600px, ${whole})`]);
	// Two cells over two columns each are four columns, half of the view each.
	const spanned =
		'<table><tr><td colspan="2"><img width="600"></td><td colspan="2"><img width="600"></td></tr></table>';
	assert.deepEqual(floors(spanned), Array(2).fill(`min(600px, ${part(2)})`));
});

test("pictures side by side divide the table's width, a text column beside one does not", () => {
	const two = '<table width="200"><tr><td><img width="200"></td><td><img width="200"></td></tr></table>';
	assert.deepEqual(
		floors(two),
		Array(2).fill("min(200px, calc(min((100vw - 24px) * 0.5000, 200px * 0.5000) - 1px - 1px - 2px))"),
	);
	const beside = '<table width="300"><tr><td><img width="200"></td><td>Noor de Wit</td></tr></table>';
	assert.deepEqual(floors(beside), ["min(200px, calc(min((100vw - 24px) * 0.5000, 300px) - 1px - 1px - 2px))"]);
});

test("a picture outside a table, or with a minimum of its own, is left alone", () => {
	assert.deepEqual(floors('<p><img width="120"></p>'), [""]);
	assert.deepEqual(floors(cells('<img width="120" style="min-width:10px">')), ["10px"]);
});
