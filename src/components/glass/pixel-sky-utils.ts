// The pixel sky: soft clouds as a grid of square cells, shaped by smooth value noise in two horizontal bands and
// thresholded with an ordered-dither matrix, so density becomes a dot pattern; and the pixel kite on its string.
// Pure: one cell is one pixel of a small buffer, which the canvas scales up (pixel-sky-canvas.tsx).
//
// The noise is worked out into a tile that repeats sideways and is wider than the screen. A frame only reads it at the
// band's offset, so drifting costs a lookup and a comparison per cell, and most resizes keep the tile.

import { lineCells, pixelKite } from "./pixel-kite-utils";
import type { PixelSkyColors, PixelSkyLayout, PixelSkyPose, PixelSkyScene, Rgba } from "./pixel-sky-types";

/** CSS pixels per cell. */
export const PIXEL_CELL = 5;
/**
 * Positions the drift takes per second, which is also how often the canvas is redrawn at most. Behind the app's sheets
 * every new frame has each blur worked out again, so the sky there moves in far fewer steps.
 */
const STEPS: Record<PixelSkyLayout, number> = { sky: 2, page: 8, scene: 8 };

/**
 * The 8 by 8 Bayer matrix, as thresholds between 0 and 1.
 *
 * @public Exercised by the unit tests.
 */
export const BAYER: readonly number[] = (() => {
	let matrix = [[0]];
	for (let size = 1; size < 8; size *= 2)
		matrix = Array.from({ length: size * 2 }, (_, y) =>
			Array.from(
				{ length: size * 2 },
				(_, x) => 4 * matrix[y % size]![x % size]! + [0, 2, 3, 1][2 * Math.floor(y / size) + Math.floor(x / size)]!,
			),
		);
	return matrix.flat().map((value) => (value + 0.5) / 64);
})();

/** A repeatable value between 0 and 1 for a lattice point. */
function hash(x: number, y: number, seed: number): number {
	let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(seed, 1442695041);
	h = Math.imul(h ^ (h >>> 13), 1274126177);
	return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const smooth = (t: number) => t * t * (3 - 2 * t);

/** Value noise that repeats every `wrap` lattice points sideways. */
function noise(x: number, y: number, wrap: number, seed: number): number {
	const x0 = Math.floor(x);
	const y0 = Math.floor(y);
	const tx = smooth(x - x0);
	const ty = smooth(y - y0);
	const left = ((x0 % wrap) + wrap) % wrap;
	const right = (left + 1) % wrap;
	const top = hash(left, y0, seed) * (1 - tx) + hash(right, y0, seed) * tx;
	const bottom = hash(left, y0 + 1, seed) * (1 - tx) + hash(right, y0 + 1, seed) * tx;
	return top * (1 - ty) + bottom * ty;
}

/** Cells across and down of the broadest noise: clouds are wider than they are tall. */
const WAVE_X = 44;
const WAVE_Y = 17;

/** Four octaves of the noise, between 0 and 1. */
function fbm(x: number, y: number, wraps: number, seed: number): number {
	let sum = 0;
	let weight = 0.5;
	for (let octave = 0, scale = 1; octave < 4; octave++, scale *= 2, weight /= 2)
		sum += weight * noise((x / WAVE_X) * scale, (y / WAVE_Y) * scale, wraps * scale, seed + octave);
	return sum / 0.9375;
}

type BandPlan = { center: number; half: number; speed: number; seed: number };

/** Where the two bands lie, as shares of the height. */
const SKY_BANDS: readonly BandPlan[] = [
	{ center: 0.17, half: 0.17, speed: 1.4, seed: 11 },
	{ center: 0.8, half: 0.22, speed: 2.6, seed: 47 },
];
const BANDS: Record<PixelSkyLayout, readonly BandPlan[]> = {
	sky: SKY_BANDS,
	page: SKY_BANDS,
	scene: [
		{ center: 0.2, half: 0.2, speed: 1.2, seed: 23 },
		{ center: 0.82, half: 0.22, speed: 2.2, seed: 5 },
	],
};

/** From this width the app's rail is a column at the start edge, and its light text needs the sky without cloud. */
const RAIL_COLUMN_WIDTH = 1024;
/** The rail's width where the page does not say (the home page), the gaps either side of it, and the cloud's fade in. */
const RAIL_WIDTH = 246;
const RAIL_GAPS = 24;
const RAIL_FADE = 200;

/** A resize keeps the tile while the height stays within this share of the one it was made for (a phone's URL bar). */
const TILE_HEIGHT_SLACK = 0.2;

/** The widest sign-in card (the one with steps): the column a `page` sky stands clear of where the page says none. */
const COLUMN_WIDTH = 576;
/**
 * The kite flies beside the column from this width, where the room next to it is this many kites wide: its tail trails
 * well to one side.
 */
const BESIDE_COLUMN_WIDTH = 900;
const BESIDE_ROOM = 1.5;

/** The kite's width in cells and where its bridle is, per layout. */
function placeKite(cols: number, rows: number, cell: number, layout: PixelSkyLayout, column: number | undefined) {
	const width = cols * cell;
	const cells = Math.round(Math.min(128, Math.max(84, width * 0.09)) / cell);
	if (layout === "scene")
		return {
			cells: Math.max(14, Math.round(Math.min(cols * 0.46, rows * 0.4))),
			bridleX: Math.round(cols * 0.52),
			bridleY: Math.round(rows * 0.3),
		};
	if (layout === "page") {
		const middle = column ?? COLUMN_WIDTH;
		return width >= BESIDE_COLUMN_WIDTH && (width - middle) / 2 >= cells * cell * BESIDE_ROOM
			? // Halfway between the column and the end edge.
				{ cells, bridleX: Math.round((cols * 3) / 4 + middle / (4 * cell)), bridleY: Math.round(rows * 0.3) }
			: { cells, bridleX: Math.round(cols * 0.76), bridleY: Math.round(rows * 0.78) };
	}
	// The place of a bridle 8% in from the start of a box at the end edge, 9% down it; or the middle of a column at the
	// end edge, where the page has one the kite should fly in.
	const boxWidth = Math.round(Math.min(cols * 0.4, 560 / cell));
	const boxHeight = Math.round(rows * 0.8);
	const inset = column ? Math.round(column / (2 * cell)) : Math.round(boxWidth * 0.92);
	return { cells, bridleX: cols - inset, bridleY: rows - Math.round(boxHeight * 0.91) };
}

/** The clouds of one size, from nothing: the costly part, a few milliseconds on a large screen. */
function buildBands(cols: number, rows: number, layout: PixelSkyLayout) {
	// Two waves wider than the screen, so a wider window still finds the tile wide enough.
	const wraps = Math.max(1, Math.ceil(cols / WAVE_X)) + 2;
	const period = wraps * WAVE_X;
	const bands = BANDS[layout].map(({ center, half, speed, seed }) => {
		const top = Math.max(0, Math.floor((center - half) * rows));
		const height = Math.max(0, Math.min(rows, Math.ceil((center + half) * rows)) - top);
		const density = new Uint8Array(period * height);
		for (let j = 0; j < height; j++) {
			const from = ((top + j) / rows - center) / half;
			// Full in the middle of the band, nothing at its edges.
			const envelope = Math.max(0, 1 - from * from);
			for (let i = 0; i < period; i++) {
				const value = (fbm(i, top + j, wraps, seed) - 0.5) * 3.4 + envelope - 0.66;
				density[j * period + i] = Math.round(Math.min(1, Math.max(0, value * envelope * 1.7)) * 255);
			}
		}
		return { center, top, tileTop: top, rows: height, speed, density };
	});
	return { period, tileRows: rows, bands };
}

/** An earlier scene's clouds moved to a new height, or null where they no longer fit. */
function reuseBands(previous: PixelSkyScene, cols: number, rows: number) {
	const { period, tileRows } = previous;
	if (cols > period || Math.abs(rows - tileRows) > tileRows * TILE_HEIGHT_SLACK) return null;
	const bands = previous.bands.map((band) => ({
		...band,
		top: band.tileTop + Math.round(band.center * (rows - tileRows)),
	}));
	return { period, tileRows, bands };
}

export function buildPixelSky(options: {
	cols: number;
	rows: number;
	/** CSS pixels per cell. */
	cell: number;
	layout: PixelSkyLayout;
	/** The rail's width in CSS pixels, as it is on screen. */
	railWidth?: number;
	/**
	 * A column in CSS pixels the kite is placed by: `page`'s centred content, which it flies beside, or a column at the
	 * end edge of `sky`, which it flies in. A column of no width leaves it no place, so only the clouds are drawn.
	 */
	column?: number;
	/** The scene this canvas showed before, of the same layout, whose clouds are kept where they still fit. */
	previous?: PixelSkyScene | null;
}): PixelSkyScene {
	const { cols, rows, cell, layout, railWidth = RAIL_WIDTH, column, previous } = options;
	const clouds = (previous && reuseBands(previous, cols, rows)) || buildBands(cols, rows, layout);

	const rail = layout === "sky" && cols * cell >= RAIL_COLUMN_WIDTH;
	const railEnd = railWidth + RAIL_GAPS;
	const { cells, bridleX, bridleY } = placeKite(cols, rows, cell, layout, column);
	const kite = pixelKite(cells);

	return {
		cols,
		rows,
		...clouds,
		clearFrom: rail ? Math.ceil(railEnd / cell) : 0,
		clearTo: rail ? Math.ceil((railEnd + RAIL_FADE) / cell) : 0,
		flies: column !== 0,
		kite,
		kiteX: bridleX - kite.bridle[0],
		kiteY: bridleY - kite.bridle[1],
		handX: cols - 1,
		handY: rows - 1,
		tail: Math.round(kite.height * (layout === "scene" ? 0.8 : 0.95)),
		steps: STEPS[layout],
	};
}

/** Where everything is `seconds` into the drift, in whole cells. */
export function pixelSkyPose(scene: PixelSkyScene, seconds: number): PixelSkyPose {
	const at = Math.floor(seconds * scene.steps) / scene.steps;
	const offsets = scene.bands.map((band) => Math.floor(at * band.speed) % scene.period);
	// Without a kite only the clouds can change a frame.
	if (!scene.flies) return { offsets, bobX: 0, bobY: 0, wave: 0 };
	return {
		offsets,
		bobX: Math.round(Math.sin(at * 0.8) * 1.2),
		bobY: Math.round(Math.sin(at * 1.5) * 1.6),
		// One step of the ripple per position where those are few, so the tail never jumps.
		wave: Math.floor(at * Math.min(6, scene.steps)),
	};
}

/** Equal keys paint equal frames. */
export function pixelSkyPoseKey(pose: PixelSkyPose): string {
	return `${pose.offsets.join()}:${pose.bobX}:${pose.bobY}:${pose.wave}`;
}

const parsed = new Map<string, Rgba>();
function hex(color: string): Rgba {
	let found = parsed.get(color);
	if (!found) {
		const value = Number.parseInt(color.slice(1), 16);
		found = [value >> 16, (value >> 8) & 255, value & 255, 255];
		parsed.set(color, found);
	}
	return found;
}

const TAIL_BOW = ["xx.xx", ".xxx.", "xx.xx"];
const TAIL_BOW_COLORS = [hex("#a98df8"), hex("#8fb0ff"), hex("#ffffff")];
const TAIL_STRING = hex("#ffffff");

/** Paints one frame into `pixels` (RGBA, `cols` by `rows`), transparent where the sky shows through. */
export function paintPixelSky(
	scene: PixelSkyScene,
	pose: PixelSkyPose,
	colors: PixelSkyColors,
	pixels: Uint8ClampedArray,
): void {
	const { cols, rows, period, clearFrom, clearTo, kite } = scene;
	pixels.fill(0);
	const set = (x: number, y: number, color: Rgba) => {
		if (x < 0 || y < 0 || x >= cols || y >= rows) return;
		const at = (y * cols + x) * 4;
		pixels[at] = color[0];
		pixels[at + 1] = color[1];
		pixels[at + 2] = color[2];
		pixels[at + 3] = color[3];
	};

	scene.bands.forEach((band, index) => {
		const offset = pose.offsets[index]!;
		for (let j = 0; j < band.rows; j++) {
			const y = band.top + j;
			const row = j * period;
			for (let x = clearFrom; x < cols; x++) {
				let density = band.density[row + ((x + offset) % period)]! / 255;
				if (x < clearTo) density *= (x - clearFrom) / (clearTo - clearFrom);
				if (density === 0) continue;
				// The matrix stays with the screen while the noise moves under it.
				const threshold = BAYER[(y & 7) * 8 + (x & 7)]!;
				if (density - 0.55 > threshold * 0.45) set(x, y, colors.cloud);
				else if (density * 1.25 > threshold) set(x, y, colors.cloudSoft);
			}
		}
	});

	if (!scene.flies) return;

	const kiteX = scene.kiteX + pose.bobX;
	const kiteY = scene.kiteY + pose.bobY;
	const bridleX = kiteX + kite.bridle[0];
	const bridleY = kiteY + kite.bridle[1];

	// The string sags from the bridle to the hand, dashed: two cells on, one off.
	const reachX = scene.handX - bridleX;
	const reachY = scene.handY - bridleY;
	const curve = (t: number, from: number, one: number, two: number, to: number) =>
		(1 - t) ** 3 * from + 3 * (1 - t) ** 2 * t * one + 3 * (1 - t) * t ** 2 * two + t ** 3 * to;
	const steps = 24;
	let previous: readonly [number, number] = [bridleX, bridleY];
	let drawn = 0;
	for (let step = 1; step <= steps; step++) {
		const t = step / steps;
		const next = [
			Math.round(curve(t, bridleX, bridleX + reachX * 0.28, bridleX + reachX * 0.67, scene.handX)),
			Math.round(curve(t, bridleY, bridleY + reachY * 0.38, bridleY + reachY * 0.76, scene.handY)),
		] as const;
		for (const [x, y] of lineCells(previous[0], previous[1], next[0], next[1]).slice(1))
			if (drawn++ % 3 !== 2) set(x, y, colors.line);
		previous = next;
	}

	// The tail hangs from the lower tip and ripples more the further down it is; three bows ride on it.
	const tipX = kiteX + kite.tip[0];
	const tipY = kiteY + kite.tip[1];
	const tailX = (k: number) =>
		tipX - Math.round(k * 0.2) + Math.round(Math.sin(k * 0.42 - pose.wave * 0.5) * 2.6 * (k / scene.tail));
	let last = tipX;
	const bows: [number, number][] = [];
	for (let k = 1; k <= scene.tail; k++) {
		const x = tailX(k);
		for (const [i, j] of lineCells(last, tipY + k - 1, x, tipY + k).slice(1)) set(i, j, TAIL_STRING);
		last = x;
		if (k % Math.max(6, Math.round(scene.tail / 3)) === 0) bows.push([x, tipY + k]);
	}
	bows.forEach(([x, y], index) =>
		TAIL_BOW.forEach((line, j) => {
			for (let i = 0; i < line.length; i++) if (line[i] === "x") set(x - 2 + i, y - 1 + j, TAIL_BOW_COLORS[index % 3]!);
		}),
	);

	for (let j = 0; j < kite.height; j++)
		for (let i = 0; i < kite.width; i++) {
			const color = kite.cells[j * kite.width + i];
			if (color) set(kiteX + i, kiteY + j, hex(color));
		}
}

/**
 * Whether any reported attribute now has another value than before the report. A MutationObserver also reports an
 * attribute written with the value it already had.
 */
export function attributesChanged(
	records: readonly { attributeName: string | null; oldValue: string | null }[],
	current: (name: string) => string | null,
): boolean {
	return records.some((record) => record.attributeName !== null && record.oldValue !== current(record.attributeName));
}
