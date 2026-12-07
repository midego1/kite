import type { SkyMotionPreference } from "@/components/appearance-preferences";

/**
 * The sky stops drifting after this long without a key, pointer or scroll.
 *
 * @public Exercised by the unit tests.
 */
export const SKY_IDLE_MS = 60_000;

/**
 * The sky holds still while something scrolls, and drifts again this long after the last scroll: a drifting sky under
 * blurred sheets costs the frames a scroll needs.
 *
 * @public Exercised by the unit tests.
 */
export const SKY_SCROLL_QUIET_MS = 1_200;

/** Reduced motion always wins; "Automatic" keeps the sky still on phones and when the browser asks to save data. */
export function skyMoves(choice: {
	preference: SkyMotionPreference;
	phone: boolean;
	saveData: boolean;
	reducedMotion: boolean;
}): boolean {
	if (choice.reducedMotion || choice.preference === "off") return false;
	return choice.preference === "on" || !(choice.phone || choice.saveData);
}

const INPUT_EVENTS = ["pointermove", "pointerdown", "keydown", "touchstart"] as const;
const SCROLL_EVENTS = ["scroll", "wheel", "touchmove"] as const;

export type SkyActivityHost = {
	window: Pick<Window, "addEventListener" | "removeEventListener" | "setTimeout" | "clearTimeout">;
	document: Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState">;
	now: () => number;
};

/**
 * Reports whether the sky should pause: while the tab is hidden, from a scroll until `quietMs` after the last one, and
 * after `idleMs` without input. It reports once at the start (a watcher that replaces a paused one must clear that
 * pause), then on each change. Input and further scrolling only note the time; one timer checks it, so a moving pointer
 * or a long scroll costs nothing. Returns the function that stops watching.
 */
export function watchSkyActivity(
	host: SkyActivityHost,
	onChange: (paused: boolean) => void,
	idleMs: number = SKY_IDLE_MS,
	quietMs: number = SKY_SCROLL_QUIET_MS,
): () => void {
	let lastInput = host.now();
	let lastScroll = -Infinity;
	let scrolling = false;
	let timer: number | undefined;
	let paused: boolean | undefined;
	const set = (next: boolean) => {
		if (next === paused) return;
		paused = next;
		onChange(next);
	};
	const hidden = () => host.document.visibilityState === "hidden";
	const wait = (ms: number) => {
		timer = host.window.setTimeout(check, ms);
	};
	const check = () => {
		timer = undefined;
		const quietLeft = lastScroll + quietMs - host.now();
		if (quietLeft > 0) return wait(quietLeft);
		scrolling = false;
		if (hidden()) return set(true);
		const idleLeft = lastInput + idleMs - host.now();
		set(idleLeft <= 0);
		if (idleLeft > 0) wait(idleLeft);
	};
	const wake = () => {
		lastInput = host.now();
		if (hidden() || scrolling) return;
		set(false);
		if (timer === undefined) wait(idleMs);
	};
	const scroll = () => {
		lastInput = lastScroll = host.now();
		// A hidden tab is already held still; the quiet period still starts, so showing it again waits the rest out.
		if (scrolling) return;
		scrolling = true;
		set(true);
		// The pending timer waits for idleness, which is much further off than the end of this scroll.
		if (timer !== undefined) host.window.clearTimeout(timer);
		wait(quietMs);
	};
	const visibility = () => (hidden() ? set(true) : wake());
	// Capture: scrolling happens inside panes, and `scroll` does not bubble.
	const options = { capture: true, passive: true };
	for (const type of INPUT_EVENTS) host.window.addEventListener(type, wake, options);
	for (const type of SCROLL_EVENTS) host.window.addEventListener(type, scroll, options);
	host.document.addEventListener("visibilitychange", visibility);
	if (hidden()) set(true);
	else wake();
	return () => {
		for (const type of INPUT_EVENTS) host.window.removeEventListener(type, wake, options);
		for (const type of SCROLL_EVENTS) host.window.removeEventListener(type, scroll, options);
		host.document.removeEventListener("visibilitychange", visibility);
		if (timer !== undefined) host.window.clearTimeout(timer);
	};
}
