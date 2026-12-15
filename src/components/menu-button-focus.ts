const BUTTON = "[data-mobile-menu]";
/** The longest a drawer that closed without a navigation is watched. */
const HOLD_MS = 10_000;

const onScreen = (element: Element) => element.getClientRects().length > 0 && !element.closest("[inert]");

/** Tells the running hold that a navigation has put its page on screen. */
let navigated: (() => void) | null = null;

/** The menu button that is on screen: the list's, the reader's or the phone header's. */
export function menuButton(): HTMLElement | null {
	return [...document.querySelectorAll<HTMLElement>(BUTTON)].find(onScreen) ?? null;
}

/** Called once a navigation has committed: the button it left in place is the last one the hold has to find. */
export function menuButtonNavigated(): void {
	navigated?.();
}

/**
 * Keeps focus on a menu button after the drawer has given it back. Closing can race a navigation (a mailbox chosen
 * while a message is open): the button that took focus then leaves with its page, so the one that replaces it takes
 * over. Lets go once that navigation has committed, or as soon as the reader does something else.
 */
export function holdMenuButtonFocus(): void {
	let held = document.activeElement;
	if (held && held !== document.body && !held.matches(BUTTON)) return;
	let arrived = false;
	const follow = () => {
		// Asked without measuring, so an unrelated change to the page (new mail in the list) forces no layout.
		const settled = held !== document.body && held?.isConnected && document.activeElement === held;
		if (!settled || held?.closest("[inert], [hidden]")) {
			const next = menuButton();
			if (!next) return;
			next.focus();
			held = next;
		}
		if (arrived) release();
	};
	const committed = () => {
		arrived = true;
		follow();
	};
	const moved = (event: Event) => {
		if (!(event.target instanceof Element && event.target.matches(BUTTON))) release();
	};
	const observer = new MutationObserver(follow);
	const timer = window.setTimeout(release, HOLD_MS);
	function release() {
		if (navigated === committed) navigated = null;
		observer.disconnect();
		window.clearTimeout(timer);
		document.removeEventListener("focusin", moved, true);
		document.removeEventListener("pointerdown", release, true);
		document.removeEventListener("keydown", release, true);
	}
	// A drawer closed again before the last hold let go takes its place.
	navigated = committed;
	document.addEventListener("focusin", moved, true);
	document.addEventListener("pointerdown", release, true);
	document.addEventListener("keydown", release, true);
	observer.observe(document.body, {
		childList: true,
		subtree: true,
		attributes: true,
		attributeFilter: ["inert", "hidden"],
	});
	follow();
}
