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
/** Columns per table, counted once: a message's table does not change after it is drawn. */
const columns = new WeakMap<HTMLTableElement, { filled: number; pictured: number }>();

/** A style length or a `width="120"` attribute as a CSS length; null for a percentage, `auto` or nothing. */
function length(style: string, attribute: string | null): string | null {
	if (style) return ABSOLUTE_LENGTH.test(style) ? style : null;
	const pixels = attribute?.match(PIXELS);
	return pixels ? `${pixels[1]}px` : null;
}

/** `50%` as 0.5; null for anything that is not a percentage. */
function fraction(value: string | null): number | null {
	return value?.trim().endsWith("%") ? Number.parseFloat(value) / 100 : null;
}

function times(width: string, part: number): string {
	return part === 1 ? width : `calc(${width} * ${part})`;
}

/** The width the picture would have if nothing squeezed it; null when that is not known (yet). */
function ownWidth(image: HTMLImageElement, cell: HTMLTableCellElement): string | null {
	// A percentage follows the column, so only a column with a size of its own says how wide the picture is meant to be.
	const percentage = fraction(image.style.width || image.getAttribute("width"));
	if (percentage !== null) {
		const column = length(cell.style.width, cell.getAttribute("width"));
		return column ? times(column, percentage) : null;
	}
	const width = length(image.style.width, image.getAttribute("width"));
	if (width) return width;
	const { naturalWidth, naturalHeight } = image;
	if (!naturalWidth || !naturalHeight) return null;
	// A height in the style sets the width through the picture's shape; a height attribute loses to `height:auto`.
	const height = length(image.style.height, null);
	return height ? `calc(${height} * ${naturalWidth / naturalHeight})` : `${naturalWidth}px`;
}

/**
 * The sender's largest width, which the floor may not pass (`min-width` would win over it). A percentage below 100 is
 * taken of the column where that has a width, else of the picture's own, as a column sized by its picture does.
 */
function largestWidth(image: HTMLImageElement, cell: HTMLTableCellElement, own: string): string | null {
	const percentage = fraction(image.style.maxWidth);
	if (percentage === null) return length(image.style.maxWidth, null);
	return percentage < 1 ? times(length(cell.style.width, cell.getAttribute("width")) ?? own, percentage) : null;
}

/**
 * The columns of a table that hold anything in some row, and those that hold a picture. Spacer columns, empty all the
 * way down, do not count.
 */
function tableColumns(table: HTMLTableElement): { filled: number; pictured: number } {
	let counted = columns.get(table);
	if (counted) return counted;
	const filled = new Set<number>();
	const pictured = new Set<number>();
	for (const row of Array.from(table.rows)) {
		let at = 0;
		for (const cell of Array.from(row.cells)) {
			const picture = cell.querySelector("img") !== null;
			const anything = picture || /\S/.test(cell.textContent ?? "");
			for (let end = at + cell.colSpan; at < end; at += 1) {
				if (anything) filled.add(at);
				if (picture) pictured.add(at);
			}
		}
	}
	counted = { filled: Math.max(1, filled.size), pictured: Math.max(1, pictured.size) };
	columns.set(table, counted);
	return counted;
}

/** A cell's padding on one side, as the mail writes it (its style, else the table's `cellpadding`). */
function padding(style: string, table: HTMLTableElement): string {
	return length(style, table.getAttribute("cellpadding")) ?? DEFAULT_PADDING;
}

/**
 * The width a picture's cell can count on: its part of the view by the table's columns, at most its part of the table's
 * own width among the columns with pictures, less the padding, through nested tables from the outside in.
 */
function room(cell: HTMLTableCellElement): string {
	const cells: HTMLTableCellElement[] = [];
	for (let at: HTMLTableCellElement | null = cell; at; at = at.parentElement?.closest("td,th") ?? null)
		cells.unshift(at);
	let room = `100vw - ${VIEW_MARGIN}`;
	for (const at of cells) {
		const table = at.closest("table");
		if (!table) continue;
		const { filled, pictured } = tableColumns(table);
		const part = Math.min(1, at.colSpan / filled);
		const columnsRoom = part < 1 ? `(${room}) * ${part.toFixed(4)}` : room;
		// A table with a width of its own holds its pictures to it, so one without a size does not push it wider.
		const width = length(table.style.width, table.getAttribute("width"));
		const share = Math.min(1, at.colSpan / pictured);
		const tableRoom = width && (share < 1 ? `${width} * ${share.toFixed(4)}` : width);
		room = `${tableRoom ? `min(${columnsRoom}, ${tableRoom})` : columnsRoom} - ${padding(at.style.paddingLeft, table)} - ${padding(at.style.paddingRight, table)} - ${CELL_SPACING}`;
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
		const limit = largestWidth(image, cell, width);
		image.style.minWidth = `min(${[width, limit, room(cell)].filter(Boolean).join(", ")})`;
	}
}
