// The logo kite (public/kite.svg) redrawn on a coarse grid. Pure: the sky's kite is rasterized at the size it is flown,
// and the small brand mark (public/kite-pixel.svg) is placed by hand, because so few cells come out ragged otherwise.
import type { PixelKiteColors, PixelSprite } from "./pixel-sky-types";

type Point = readonly [number, number];

/** The logo's corners and the crossing of its spars, in the logo's own coordinates. */
const TOP: Point = [62, 5];
const RIGHT: Point = [85, 50];
const BOTTOM: Point = [28, 91];
const LEFT: Point = [11, 25];
const CROSS: Point = [49, 37.9];

const OUTLINE_POLYGON = [TOP, RIGHT, BOTTOM, LEFT];
const SPARS: readonly (readonly [Point, Point])[] = [
	[LEFT, RIGHT],
	[TOP, BOTTOM],
];

const WIDTH = RIGHT[0] - LEFT[0];
const HEIGHT = BOTTOM[1] - TOP[1];

/** On the sky: pale to deep indigo, lit from the upper left, with a dark edge so it reads over cloud and dusk alike. */
const SKY_KITE_COLORS: PixelKiteColors = {
	panels: ["#cbd9ff", "#8fb0ff", "#a98df8", "#7c68e8"],
	shade: ["#b4c8ff", "#7b9cfa", "#9577f0", "#6350d2"],
	spar: "#ffffff",
	outline: "#252a6e",
};

/** The brand mark on its 14 by 14 grid: the upper left panel, the two at the sides, the lower right, and the spars. */
const MARK = [
	"........aa....",
	".....aaaasb...",
	"..aaaaaasbb...",
	"aaaaaaaasbbb..",
	"bbsssaasbbbb..",
	".bbbbssssbbbb.",
	".bbbbbsccsssb.",
	".bbbbbscccccsb",
	"..bbbsccccccc.",
	"..bbbsccccc...",
	"..bbscccc.....",
	"...bsccc......",
	"...bcc........",
	"...bc.........",
];
const MARK_COLORS: Record<string, string> = { a: "#8aa6ff", b: "#8f93fb", c: "#8f7cef", s: "#e6e9ff" };

/** @public Draws public/kite-pixel.svg; the unit tests hold the file to it. */
export function pixelKiteMark(): PixelSprite {
	return {
		width: MARK[0]!.length,
		height: MARK.length,
		cells: MARK.flatMap((row) => [...row].map((key) => MARK_COLORS[key] ?? null)),
		bridle: [7, 5],
		tip: [3, 13],
	};
}

/** Which side of the line `a`→`b` the point is on: the sign of the cross product. */
function side(a: Point, b: Point, x: number, y: number): number {
	return (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
}

function inside(x: number, y: number): boolean {
	return OUTLINE_POLYGON.every((a, i) => side(a, OUTLINE_POLYGON[(i + 1) % 4]!, x, y) >= 0);
}

/** Cells of a straight line between two cells (Bresenham). */
export function lineCells(x0: number, y0: number, x1: number, y1: number): Point[] {
	const cells: Point[] = [];
	const dx = Math.abs(x1 - x0);
	const dy = -Math.abs(y1 - y0);
	const sx = x0 < x1 ? 1 : -1;
	const sy = y0 < y1 ? 1 : -1;
	let error = dx + dy;
	for (let x = x0, y = y0; ;) {
		cells.push([x, y]);
		if (x === x1 && y === y1) return cells;
		const twice = 2 * error;
		if (twice >= dy) {
			error += dy;
			x += sx;
		}
		if (twice <= dx) {
			error += dx;
			y += sy;
		}
	}
}

/**
 * The kite `width` cells wide: four panels split by the two spars, a dithered shade towards the lower edge of each and a
 * one-cell outline. `bridle` and `tip` are where the string and the tail are tied.
 */
export function pixelKite(width: number, colors: PixelKiteColors = SKY_KITE_COLORS): PixelSprite {
	const scale = width / WIDTH;
	const height = Math.round(HEIGHT * scale);
	const toCell = ([x, y]: Point): Point => [
		Math.min(width - 1, Math.max(0, Math.floor((x - LEFT[0]) * scale))),
		Math.min(height - 1, Math.max(0, Math.floor((y - TOP[1]) * scale))),
	];
	const covered = (i: number, j: number) =>
		i >= 0 && j >= 0 && i < width && j < height && inside((i + 0.5) / scale + LEFT[0], (j + 0.5) / scale + TOP[1]);
	const cells: (string | null)[] = new Array(width * height).fill(null);
	for (let j = 0; j < height; j++)
		for (let i = 0; i < width; i++) {
			if (!covered(i, j)) continue;
			const x = (i + 0.5) / scale + LEFT[0];
			const y = (j + 0.5) / scale + TOP[1];
			const upper = side(LEFT, RIGHT, x, y) < 0;
			const left = side(TOP, BOTTOM, x, y) > 0;
			const panel = upper ? (left ? 0 : 1) : left ? 2 : 3;
			// A checkerboard where the panel turns away from the light.
			const turned = (upper ? y > CROSS[1] - 9 : y > CROSS[1] + 24) && (i + j) % 2 === 0;
			cells[j * width + i] = (turned ? colors.shade : colors.panels)[panel]!;
		}
	const edge = (i: number, j: number) =>
		!(covered(i - 1, j) && covered(i + 1, j) && covered(i, j - 1) && covered(i, j + 1));
	for (const [from, to] of SPARS)
		for (const [i, j] of lineCells(...toCell(from), ...toCell(to)))
			if (covered(i, j)) cells[j * width + i] = colors.spar;
	for (let j = 0; j < height; j++)
		for (let i = 0; i < width; i++) if (covered(i, j) && edge(i, j)) cells[j * width + i] = colors.outline;
	// The lower corner is too sharp to cover its own cell at every size: the tail ties to the lowest row there is.
	const lowest = Math.floor(cells.findLastIndex(Boolean) / width);
	const first = cells.findIndex((color, at) => color !== null && at >= lowest * width);
	return { width, height, cells, bridle: toCell(CROSS), tip: [first - lowest * width, lowest] };
}

/**
 * The sprite as SVG: one rectangle per run of a colour in a row.
 *
 * @public Writes public/kite-pixel.svg; the unit tests hold the file to it.
 */
export function pixelSpriteSvg(sprite: PixelSprite): string {
	const size = Math.max(sprite.width, sprite.height);
	const dx = (size - sprite.width) / 2;
	const dy = (size - sprite.height) / 2;
	const rects: string[] = [];
	for (let j = 0; j < sprite.height; j++)
		for (let i = 0; i < sprite.width;) {
			const color = sprite.cells[j * sprite.width + i];
			let end = i + 1;
			while (end < sprite.width && sprite.cells[j * sprite.width + end] === color) end++;
			if (color) rects.push(`<path fill="${color}" d="M${i + dx} ${j + dy}h${end - i}v1h-${end - i}z"/>`);
			i = end;
		}
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges">\n${rects.join("\n")}\n</svg>\n`;
}
