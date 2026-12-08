/** What the reader beside the list needs to keep Reply, Archive, Snooze, Trash and Mark in its toolbar. */
const READER_TOOLS_ROOM = 780;
/** The design's 21rem, for windows under 1200px. */
const COMPACT_LIST_WIDTH = 336;

/**
 * The list's width in the glass design on a wide window, for panes (list, gap and reader) this wide: the design's share
 * (0.8 against the reader's 1, at most 35rem) as far as the reader keeps room for its tools, of which it has more than
 * the design; otherwise the classic 360px.
 */
export function glassListWidth(panes: number): number {
	// The gap between the two sheets.
	const room = panes - 12;
	const share = Math.round((room * 0.8) / 1.8);
	return Math.min(560, Math.max(360, Math.min(share, room - READER_TOOLS_ROOM)));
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
	/** The window is under 1200px. */
	compact: boolean;
	/** `glassListWidth` of the panes as measured. */
	roomWidth: number;
}): number {
	const { glass, below, hinged, chosen, saved, compact, roomWidth } = options;
	if (!glass || below || hinged || chosen) return saved;
	return compact ? COMPACT_LIST_WIDTH : roomWidth;
}
