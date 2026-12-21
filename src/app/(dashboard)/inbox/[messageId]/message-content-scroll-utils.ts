/** Where a scroll pane was last seen, from its scroll events. */
export type SeenScroll<T> = { element: T | null; top: number };

/**
 * Whether the pane must be scrolled back to its top for the next message: only the pane that was seen scrolled.
 * Another element (the reader was drawn again) starts at the top by itself.
 */
export function needsScrollReset<T>(seen: SeenScroll<T>, element: T): boolean {
	return seen.element === element && seen.top > 0;
}
