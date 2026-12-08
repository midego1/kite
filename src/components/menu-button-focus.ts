const BUTTON = "[data-mobile-menu]";
/** Long enough for a navigation on a slow connection to replace the page under the closed drawer. */
const HOLD_MS = 10_000;

const onScreen = (element: Element) => element.getClientRects().length > 0 && !element.closest("[inert]");

/** The menu button that is on screen: the list's, the reader's or the phone header's. */
export function menuButton(): HTMLElement | null {
	return [...document.querySelectorAll<HTMLElement>(BUTTON)].find(onScreen) ?? null;
}

/**
 * Keeps focus on a menu button after the drawer has given it back. Closing can race a navigation (a mailbox chosen
 * while a message is open): the button that took focus then leaves with its page, so the one that replaces it takes
 * over. Lets go as soon as the reader does something else.
 */
export function holdMenuButtonFocus(): void {
	let held = document.activeElement;
	if (held && held !== document.body && !held.matches(BUTTON)) return;
	const follow = () => {
		if (held && held !== document.body && held.isConnected && onScreen(held)) return;
		const next = menuButton();
		next?.focus();
		if (next) held = next;
	};
	const moved = (event: Event) => {
		if (!(event.target instanceof Element && event.target.matches(BUTTON))) release();
	};
	const observer = new MutationObserver(follow);
	const timer = window.setTimeout(release, HOLD_MS);
	function release() {
		observer.disconnect();
		window.clearTimeout(timer);
		document.removeEventListener("focusin", moved, true);
		document.removeEventListener("pointerdown", release, true);
		document.removeEventListener("keydown", release, true);
	}
	document.addEventListener("focusin", moved, true);
	document.addEventListener("pointerdown", release, true);
	document.addEventListener("keydown", release, true);
	observer.observe(document.body, { childList: true, subtree: true, attributes: true });
	follow();
}
