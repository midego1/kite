/**
 * Keeps a picture in a table from shrinking to nothing. A percentage `max-width` (`img{max-width:100%}`, which lets a
 * wide picture fit a phone) also lets a picture count for nothing when a table shares out its width, so a cell beside it
 * with `width="100%"`, or with much text, takes all of it and the picture is laid out at 0×0. Each picture in a cell
 * gets a `min-width`: the size the sender gave it, but never more than its column's share of the view, so a wide
 * picture and several side by side still fit. CSS alone cannot say this, because no value reads a picture's own width.
 */

const ABSOLUTE_LENGTH = /^\d*\.?\d+(?:px|pt|pc|in|cm|mm|r?em|ex|ch)$/i;
const PIXELS = /^\s*(\d*\.?\d+)\s*(?:px)?\s*$/i;
/** Kept free beside the tables, for borders and margins the mail adds. */
const VIEW_MARGIN = "24px";
/** What a browser puts around a cell when the mail says nothing. */
const DEFAULT_PADDING = "1px";
const CELL_SPACING = "2px";
/** Filled columns per table, counted once: a message's table does not change after it is drawn. */
const columns = new WeakMap<HTMLTableElement, number>();

/** A style length or a `width="120"` attribute as a CSS length; null for a percentage, `auto` or nothing. */
function length(style: string, attribute: string | null): string | null {
	if (style) return ABSOLUTE_LENGTH.test(style) ? style : null;
	const pixels = attribute?.match(PIXELS);
	return pixels ? `${pixels[1]}px` : null;
}

function isPercentage(image: HTMLImageElement): boolean {
	return (image.style.width || image.getAttribute("width") || "").includes("%");
}

/** The width the picture would have if nothing squeezed it; null when that is not known (yet). */
function ownWidth(image: HTMLImageElement, cell: HTMLTableCellElement): string | null {
	// A percentage follows the column, so only a column with a size of its own says how wide the picture is meant to be.
	if (isPercentage(image)) return length(cell.style.width, cell.getAttribute("width"));
	const width = length(image.style.width, image.getAttribute("width"));
	if (width) return width;
	const { naturalWidth, naturalHeight } = image;
	if (!naturalWidth || !naturalHeight) return null;
	// A height in the style sets the width through the picture's shape; a height attribute loses to `height:auto`.
	const height = length(image.style.height, null);
	return height ? `calc(${height} * ${naturalWidth / naturalHeight})` : `${naturalWidth}px`;
}

function isFilled(cell: HTMLTableCellElement): boolean {
	return cell.querySelector("img") !== null || /\S/.test(cell.textContent ?? "");
}

/** The columns of a table that hold anything in some row. Spacer columns, empty all the way down, do not count. */
function filledColumns(table: HTMLTableElement): number {
	let count = columns.get(table);
	if (count !== undefined) return count;
	const filled = new Set<number>();
	for (const row of Array.from(table.rows)) {
		let at = 0;
		for (const cell of Array.from(row.cells)) {
			if (isFilled(cell)) filled.add(at);
			at += cell.colSpan;
		}
	}
	count = Math.max(1, filled.size);
	columns.set(table, count);
	return count;
}

/** A cell's padding on one side, as the mail writes it (its style, else the table's `cellpadding`). */
function padding(style: string, table: HTMLTableElement): string {
	return length(style, table.getAttribute("cellpadding")) ?? DEFAULT_PADDING;
}

/**
 * The width a picture's cell can count on: its part of the view by the table's columns, at most the table's own width,
 * less the padding, through nested tables from the outside in.
 */
function room(cell: HTMLTableCellElement): string {
	const cells: HTMLTableCellElement[] = [];
	for (let at: HTMLTableCellElement | null = cell; at; at = at.parentElement?.closest("td,th") ?? null)
		cells.unshift(at);
	let room = `100vw - ${VIEW_MARGIN}`;
	for (const at of cells) {
		const table = at.closest("table");
		if (!table) continue;
		const part = Math.min(1, at.colSpan / filledColumns(table));
		const columnsRoom = part < 1 ? `(${room}) * ${part.toFixed(4)}` : room;
		// A table with a width of its own holds its pictures to it, so one without a size does not push it wider.
		const width = length(table.style.width, table.getAttribute("width"));
		room = `${width ? `min(${columnsRoom}, ${width})` : columnsRoom} - ${padding(at.style.paddingLeft, table)} - ${padding(at.style.paddingRight, table)} - ${CELL_SPACING}`;
	}
	return `calc(${room})`;
}

/**
 * Sets the floor on the pictures in table cells among `images`. Safe to repeat: a picture that has a `min-width`, from
 * the sender or from an earlier pass, is left as it is, and one whose width is not known yet waits for its load.
 */
export function holdPictureWidths(images: Iterable<HTMLImageElement>): void {
	for (const image of images) {
		if (image.style.minWidth) continue;
		const cell = image.closest<HTMLTableCellElement>("td,th");
		if (!cell) continue;
		const width = ownWidth(image, cell);
		if (!width) continue;
		const limit = length(image.style.maxWidth, null);
		image.style.minWidth = `min(${[width, limit, room(cell)].filter(Boolean).join(", ")})`;
	}
}
