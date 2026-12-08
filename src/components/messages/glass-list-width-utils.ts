/** What the reader beside the list needs to keep Reply, Archive, Snooze, Trash and Mark in its toolbar. */
const READER_TOOLS_ROOM = 780;

/**
 * The list's width in the glass design until someone drags it. Under 1200px it is the design's 21rem. Above, it takes
 * the design's share of what the rail leaves (0.8 against the reader's 1, at most 35rem) as far as the reader keeps
 * room for its tools, of which it has more than the design; otherwise it stays at the classic 360px.
 * @public Exercised by the unit tests.
 */
export function glassListWidth(viewport: number): number {
	if (viewport < 1200) return 336;
	// The rail (16rem) and the four gaps around and between the sheets.
	const room = viewport - 256 - 4 * 12;
	const share = Math.round((room * 0.8) / 1.8);
	return Math.min(560, Math.max(360, Math.min(share, room - READER_TOOLS_ROOM)));
}

/**
 * The width the list starts at. The classic default, saved or not, stands for "not chosen", and in the glass design
 * the list beside the reader then takes the design's width; a hinge or a list above the reader keeps its own rules.
 */
export function shownListWidth(options: {
	glass: boolean;
	below: boolean;
	hinged: boolean;
	saved: number;
	classicDefault: number;
}): number {
	const { glass, below, hinged, saved, classicDefault } = options;
	if (!glass || below || hinged || saved !== classicDefault) return saved;
	return glassListWidth(window.innerWidth);
}
