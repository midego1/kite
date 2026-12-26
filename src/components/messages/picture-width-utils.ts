/**
 * Keeps a picture in a table from being squeezed to nothing. A percentage `max-width` (`img{max-width:100%}`, which
 * lets a wide picture fit a phone) also lets a picture count for nothing when a table shares out its width, so a
 * `width="100%"` cell beside a signature logo takes all of it and the logo is laid out at 0×0.
 *
 * The browser says what the sender meant: a table picture drawn tiny is measured once more without Kite's `max-width`,
 * and where it is wider there and its cell grows with it, it is held at that width, up to its part of the view. Every
 * other picture is left alone.
 */

/** On the root while pictures are measured: the frame's and print's styles leave their `max-width` off then. */
export const UNCAPPED_ATTRIBUTE = "data-kite-uncapped";
/** A picture drawn narrower than this may have been squeezed. */
const SQUEEZED_BELOW = 48;
/** A picture inside more tables than this is left as it is; mail that people send does not come near it. */
const MOST_TABLES = 20;
/**
 * With more pictures squeezed than this the mail is left as it is: holding them takes two more layouts of the whole
 * mail, which one built to be that large makes slow.
 */
const MOST_SQUEEZED = 500;
/**
 * A mail whose cells span more extra columns and rows than this together is left as it is: such a table is slow to lay
 * out, and holding would lay it out twice more. Mail that people send does not come near it.
 */
const MOST_SPANNED = 10_000;
/** Kept free beside the tables, for borders and margins the mail adds. */
const VIEW_MARGIN = 24;
/**
 * The pictures that are no wider without the `max-width` (a tracker, a small icon), with what they were measured at,
 * so that a later pass measures them again only when that changed.
 */
const asSent = new WeakMap<HTMLImageElement, string>();

type Squeezed = { image: HTMLImageElement; cells: HTMLTableCellElement[]; width: number; at: string };
type Share = { parts: number; around: number };

/** The cells around a picture, from the innermost out; none outside a table or inside too many. */
function cellsAround(image: HTMLImageElement): HTMLTableCellElement[] {
	const cells: HTMLTableCellElement[] = [];
	for (let cell = image.closest<HTMLTableCellElement>("td,th"); cell;) {
		if (cells.push(cell) > MOST_TABLES) return [];
		cell = cell.parentElement?.closest<HTMLTableCellElement>("td,th") ?? null;
	}
	return cells;
}

/** The columns and rows the cells of a mail span beyond their own. */
function spanned(doc: Document): number {
	let sum = 0;
	for (const cell of doc.querySelectorAll<HTMLTableCellElement>("td,th"))
		sum += cell.colSpan - 1 + Math.max(0, cell.rowSpan - 1);
	return sum;
}

/** The cells of a row that hold anything; an empty spacer cell takes no part of the view. */
function filledCells(row: HTMLTableRowElement, counted: Map<HTMLTableRowElement, number>): number {
	let count = counted.get(row);
	if (count === undefined) {
		const filled = Array.from(row.cells).filter(
			(cell) => cell.childElementCount > 0 || /\S/.test(cell.textContent ?? ""),
		);
		count = Math.max(1, filled.length);
		counted.set(row, count);
	}
	return count;
}

/**
 * A cell's part of the view: one in `parts`, shared by the filled cells of each row around it, less the `around` pixels
 * of padding and spacing of those cells. `cells` run from the innermost out; each cell is read once.
 */
function share(
	cells: HTMLTableCellElement[],
	view: Window,
	rows: Map<HTMLTableRowElement, number>,
	shares: Map<HTMLTableCellElement, Share>,
): Share {
	let found: Share = { parts: 1, around: 0 };
	for (let i = cells.length - 1; i >= 0; i -= 1) {
		const cell = cells[i];
		let own = shares.get(cell);
		if (!own) {
			const style = view.getComputedStyle(cell);
			const parts = filledCells(cell.parentElement as HTMLTableRowElement, rows);
			// A cell inherits its table's spacing.
			const around = [style.paddingLeft, style.paddingRight, style.borderSpacing]
				.map((value) => Number.parseFloat(value) || 0)
				.reduce((sum, value) => sum + value);
			own = { parts: found.parts * parts, around: found.around / parts + around };
			shares.set(cell, own);
		}
		found = own;
	}
	return found;
}

/**
 * Holds the squeezed pictures in table cells among `images`, which belong to one document. It reads the layout at most
 * twice, whatever the number of pictures, and writes after reading. Safe to repeat: a picture that has a `min-width`,
 * from the sender or from an earlier pass, is left as it is.
 */
export function holdPictureWidths(images: Iterable<HTMLImageElement>): void {
	const squeezed: Squeezed[] = [];
	for (const image of images) {
		if (image.style.minWidth) continue;
		const width = image.width;
		if (width >= SQUEEZED_BELOW) continue;
		// Until a picture has a size, what would be measured is its alternative text; its load asks again.
		if (!image.naturalWidth && !image.getAttribute("width") && !image.style.width) continue;
		const cells = cellsAround(image);
		if (!cells.length) continue;
		const at = `${image.ownerDocument.documentElement.clientWidth} ${width} ${image.complete}`;
		if (asSent.get(image) === at) continue;
		if (squeezed.push({ image, cells, width, at }) > MOST_SQUEEZED) return;
	}
	if (!squeezed.length) return;
	const doc = squeezed[0].image.ownerDocument;
	const { documentElement: root, defaultView: view } = doc;
	if (!view || spanned(doc) > MOST_SPANNED) return;
	const rows = new Map<HTMLTableRowElement, number>();
	const shares = new Map<HTMLTableCellElement, Share>();
	const held: [HTMLImageElement, string][] = [];
	// On and off in one task, so the layout without the `max-width` is never painted. All reading happens in it.
	root.setAttribute(UNCAPPED_ATTRIBUTE, "");
	for (const { image, cells, width, at } of squeezed) {
		const uncapped = image.width;
		// A picture its cell does not grow with is in a box the sender sized, such as a round avatar: that box stays.
		if (uncapped <= width || uncapped > cells[0].clientWidth) {
			asSent.set(image, at);
			continue;
		}
		const { parts, around } = share(cells, view, rows, shares);
		// CSS, so it follows a phone that is turned.
		held.push([image, `min(${uncapped}px, calc((100vw - ${VIEW_MARGIN}px) / ${parts} - ${around}px))`]);
	}
	root.removeAttribute(UNCAPPED_ATTRIBUTE);
	for (const [image, floor] of held) image.style.minWidth = floor;
}
