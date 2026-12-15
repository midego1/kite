/** The one action waiting for the drawer to finish closing. */
let waiting: (() => void) | null = null;

export function holdDrawerHandoff(action: () => void) {
	waiting = action;
}

/** Called by the drawer once it has closed and given focus back to its menu button. */
export function runDrawerHandoff() {
	const action = waiting;
	waiting = null;
	action?.();
}

/**
 * Forgets what is waiting. A drawer that goes away without finishing its close (the window grows past the overlay's
 * width while it slides out, or the page changes) never runs it, and it must not run at some later close instead.
 */
export function dropDrawerHandoff() {
	waiting = null;
}
