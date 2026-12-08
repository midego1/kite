import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bundleModules } from "./support/modules-bundle.mjs";

// The pixel sky's drawing (src/components/glass/pixel-sky-utils.ts): the dither, where cloud may be, what moves, where
// the kite flies at each size and the small mark's file.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const {
	BAYER,
	PIXEL_CELL,
	buildPixelSky,
	paintPixelSky,
	pixelSkyPose,
	pixelSkyPoseKey,
	pixelKite,
	pixelKiteMark,
	pixelSpriteSvg,
} = await bundleModules("kite-pixel-sky-", [
	[
		"BAYER, PIXEL_CELL, buildPixelSky, paintPixelSky, pixelSkyPose, pixelSkyPoseKey",
		"src/components/glass/pixel-sky-utils.ts",
	],
	["pixelKite, pixelKiteMark, pixelSpriteSvg", "src/components/glass/pixel-kite-utils.ts"],
]);

const COLORS = { cloud: [1, 2, 3, 200], cloudSoft: [4, 5, 6, 90], line: [7, 8, 9, 180] };

function sky(width, height, layout = "sky", options = {}) {
	const cols = Math.ceil(width / PIXEL_CELL);
	const rows = Math.ceil(height / PIXEL_CELL);
	return buildPixelSky({ cols, rows, cell: PIXEL_CELL, layout, ...options });
}

function paint(scene, seconds) {
	const pixels = new Uint8ClampedArray(scene.cols * scene.rows * 4);
	paintPixelSky(scene, pixelSkyPose(scene, seconds), COLORS, pixels);
	return pixels;
}

/** The columns that hold a cell of cloud. */
function cloudColumns(scene, pixels) {
	const columns = [];
	for (let i = 0; i < pixels.length; i += 4)
		if ((pixels[i] === 1 && pixels[i + 1] === 2) || (pixels[i] === 4 && pixels[i + 1] === 5))
			columns.push((i / 4) % scene.cols);
	return columns;
}

test("the dither matrix is 8 by 8 with every threshold once", () => {
	assert.equal(BAYER.length, 64);
	assert.deepEqual(
		[...BAYER].sort((a, b) => a - b),
		Array.from({ length: 64 }, (_, i) => (i + 0.5) / 64),
	);
	// Neighbours are far apart, which is what makes a flat density a pattern and not a blot.
	assert.deepEqual(
		[BAYER[0], BAYER[1], BAYER[8], BAYER[9]].map((value) => value * 64 - 0.5),
		[0, 32, 48, 16],
	);
});

test("the sky draws dense and thin cloud, and the middle stays open", () => {
	const scene = sky(1440, 900);
	const pixels = paint(scene, 7);
	let dense = 0;
	let soft = 0;
	let middle = 0;
	for (let i = 0; i < pixels.length; i += 4) {
		const row = Math.floor(i / 4 / scene.cols);
		if (pixels[i] === 1 && pixels[i + 1] === 2) dense++;
		else if (pixels[i] === 4 && pixels[i + 1] === 5) soft++;
		else continue;
		if (row > scene.rows * 0.4 && row < scene.rows * 0.55) middle++;
	}
	const cells = scene.cols * scene.rows;
	assert.ok(dense > cells * 0.03 && soft > cells * 0.03, `${dense} dense, ${soft} thin of ${cells}`);
	assert.ok(dense + soft < cells * 0.5, "clouds must leave the sky showing");
	assert.equal(middle, 0, "no cloud between the two bands");
});

test("no cloud lies behind the app's rail, at any width of it and any moment", () => {
	// The icon rail, the design's own width, the default and the widest it can be dragged to.
	for (const railWidth of [72, 220, undefined, 480])
		for (const width of [1024, 1440, 2560]) {
			const scene = sky(width, 900, "sky", { railWidth });
			// The sheet starts one 12px gap in.
			const railEnd = 12 + (railWidth ?? 246);
			for (const seconds of [0, 7, 33, 120, 1000]) {
				const columns = cloudColumns(scene, paint(scene, seconds));
				assert.ok(columns.length > 0);
				assert.ok(Math.min(...columns) * PIXEL_CELL >= railEnd, `${width}px, rail ${railWidth} at ${seconds}s`);
			}
		}
});

test("a resize keeps the cloud tile until the screen outgrows it", () => {
	const first = sky(390, 760);
	const tiles = (scene) => scene.bands.map((band) => band.density);
	const same = (scene) => tiles(scene).every((tile, index) => tile === tiles(first)[index]);
	// A phone's URL bar: only the height changes, and the lower band stays near the bottom.
	const taller = sky(390, 844, "sky", { previous: first });
	assert.ok(same(taller));
	assert.ok(taller.bands[1].top > first.bands[1].top);
	// Back again is exactly where it was, not shifted twice.
	assert.deepEqual(
		sky(390, 760, "sky", { previous: taller }).bands.map((band) => band.top),
		first.bands.map((band) => band.top),
	);
	assert.ok(same(sky(500, 760, "sky", { previous: first })), "a little wider");
	assert.ok(!same(sky(1440, 760, "sky", { previous: first })), "wider than the tile");
	assert.ok(!same(sky(390, 1200, "sky", { previous: first })), "much taller");
	// The rail's width moves no cloud, only where they begin.
	const wide = sky(1440, 900, "sky", { railWidth: 220 });
	const dragged = sky(1440, 900, "sky", { railWidth: 480, previous: wide });
	assert.equal(dragged.bands[0].density, wide.bands[0].density);
	assert.ok(dragged.clearFrom > wide.clearFrom);
});

test("without a rail column the clouds reach the start edge", () => {
	// A drawer's width, and the sign-in pages at any width.
	for (const [width, layout] of [
		[800, "sky"],
		[1440, "page"],
	]) {
		const scene = sky(width, 900, layout);
		const columns = [0, 7, 20, 40].flatMap((seconds) => cloudColumns(scene, paint(scene, seconds)));
		assert.ok(Math.min(...columns) < 4, `${width}px ${layout}`);
	}
});

test("behind the app's sheets the drift takes two positions a second, elsewhere eight", () => {
	for (const [layout, steps] of [
		["sky", 2],
		["page", 8],
		["scene", 8],
	]) {
		const scene = sky(1440, 900, layout);
		const keys = new Set(Array.from({ length: 1000 }, (_, i) => pixelSkyPoseKey(pixelSkyPose(scene, 10 + i / 100))));
		assert.ok(keys.size <= steps * 10, `${layout}: ${keys.size} frames in ten seconds`);
	}
});

test("equal poses paint equal frames, and the sky drifts", () => {
	const scene = sky(1440, 900);
	assert.equal(pixelSkyPoseKey(pixelSkyPose(scene, 5)), pixelSkyPoseKey(pixelSkyPose(scene, 5.001)));
	assert.deepEqual(paint(scene, 5), paint(scene, 5.001));
	assert.notDeepEqual(paint(scene, 5), paint(scene, 9));
	// The tile repeats sideways, so a band's offset wraps instead of running out.
	const [offset] = pixelSkyPose(scene, scene.period / scene.bands[0].speed + 0.3).offsets;
	assert.ok(offset >= 0 && offset < 2);
	assert.ok(scene.period >= scene.cols);
});

test("the kite is on screen at every size, and beside the sign-in card where there is room", () => {
	for (const [width, height] of [
		[320, 568],
		[390, 844],
		[768, 1024],
		[900, 700],
		[1440, 900],
		[2560, 1440],
	])
		for (const layout of ["sky", "page"]) {
			const scene = sky(width, height, layout);
			const label = `${width}x${height} ${layout}`;
			assert.ok(scene.kiteX >= 0 && scene.kiteX + scene.kite.width <= scene.cols, label);
			assert.ok(scene.kiteY >= 0 && scene.kiteY + scene.kite.height <= scene.rows, label);
		}
	// On a phone the sign-in kite sits under the card with its whole tail and bows above the edge.
	const phone = sky(390, 844, "page");
	assert.ok(phone.kiteY + phone.kite.height + phone.tail + 4 <= phone.rows);
	const window = sky(286, 440, "scene");
	assert.ok(window.kiteX >= 0 && window.kiteX + window.kite.width <= window.cols);
	assert.ok(window.kiteY >= 0 && window.kiteY + window.kite.height <= window.rows);
});

test("beside the sign-in card, no part of the kite or its tail slips under it", () => {
	// The card with steps is the widest one: 576px, in the middle.
	for (const [width, height] of [
		[900, 700],
		[950, 800],
		[1000, 900],
		[1440, 900],
		[2560, 1440],
	]) {
		const scene = sky(width, height, "page");
		for (let seconds = 0; seconds < 12; seconds += 0.25) {
			const pixels = paint(scene, seconds);
			let first = scene.cols;
			for (let i = 0; i < pixels.length; i += 4) {
				// Anything painted that is neither cloud nor the string is the kite, its tail or a bow.
				const [r, g, a] = [pixels[i], pixels[i + 1], pixels[i + 3]];
				if (!a || (r === 1 && g === 2) || (r === 4 && g === 5) || (r === 7 && g === 8)) continue;
				first = Math.min(first, (i / 4) % scene.cols);
			}
			assert.ok(first < scene.cols, "the kite is drawn");
			assert.ok(first * PIXEL_CELL >= width / 2 + 288, `${width}px at ${seconds}s: ${first * PIXEL_CELL}`);
		}
	}
});

test("a very short or narrow canvas still paints", () => {
	for (const [width, height] of [
		[5, 5],
		[844, 40],
		[40, 900],
	]) {
		const scene = sky(width, height);
		assert.equal(paint(scene, 3).length, scene.cols * scene.rows * 4);
	}
});

test("the sky's kite ties its string and tail to cells of the kite", () => {
	for (const cells of [14, 17, 26]) {
		const kite = pixelKite(cells);
		assert.equal(kite.cells.length, kite.width * kite.height);
		for (const [x, y] of [kite.bridle, kite.tip]) assert.ok(kite.cells[y * kite.width + x], `${cells}: ${x},${y}`);
	}
});

test("public/kite-pixel.svg is the mark as drawn here", async () => {
	const mark = pixelKiteMark();
	assert.equal(mark.cells.length, mark.width * mark.height);
	assert.equal(await readFile(join(root, "public/kite-pixel.svg"), "utf8"), pixelSpriteSvg(mark));
});
