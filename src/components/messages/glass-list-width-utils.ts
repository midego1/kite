/** What the reader beside the list needs to keep Reply, Archive, Trash and Snooze in words in its toolbar. */
const READER_TOOLS_ROOM = 640;
const LIST_MIN_WIDTH = 336;
const LIST_MAX_WIDTH = 536;

/**
 * The list's width in the glass design for panes (list, gap and reader) this wide: the design's share (0.8 against the
 * reader's 1, between 21rem and 33.5rem) as far as the reader keeps room for its tools.
 */
export function glassListWidth(panes: number): number {
	// The gap between the two sheets.
	const room = panes - 12;
	const share = Math.round((room * 0.8) / 1.8);
	return Math.min(LIST_MAX_WIDTH, Math.max(LIST_MIN_WIDTH, Math.min(share, room - READER_TOOLS_ROOM)));
}

/**
 * The width the list starts at. Until someone sets one, the list beside the reader takes the design's width in the
 * glass design, which is never saved; a hinge or a list above the reader keeps its own rules.
 */
export function shownListWidth(options: {
	glass: boolean;
	below: boolean;
	hinged: boolean;
	chosen: boolean;
	saved: number;
	/** `glassListWidth` of the panes as measured. */
	roomWidth: number;
}): number {
	const { glass, below, hinged, chosen, saved, roomWidth } = options;
	return !glass || below || hinged || chosen ? saved : roomWidth;
}
