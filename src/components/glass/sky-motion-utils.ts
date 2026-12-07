import type { SkyMotionPreference } from "@/components/appearance-preferences";

/**
 * The sky stops drifting after this long without a key, pointer or scroll.
 *
 * @public Exercised by the unit tests.
 */
export const SKY_IDLE_MS = 60_000;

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

const ACTIVITY_EVENTS = ["pointermove", "pointerdown", "keydown", "wheel", "touchstart", "scroll"] as const;

export type SkyActivityHost = {
	window: Pick<Window, "addEventListener" | "removeEventListener" | "setTimeout" | "clearTimeout">;
	document: Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState">;
	now: () => number;
};

/**
 * Reports whether the sky should pause: while the tab is hidden and after `idleMs` without input. It reports once at
 * the start (a watcher that replaces a paused one must clear that pause), then on each change. Input only notes the
 * time; one timer checks it, so a moving pointer costs nothing. Returns the function that stops watching.
 */
export function watchSkyActivity(
	host: SkyActivityHost,
	onChange: (paused: boolean) => void,
	idleMs: number = SKY_IDLE_MS,
): () => void {
	let lastInput = host.now();
	let timer: number | undefined;
	let paused: boolean | undefined;
	const set = (next: boolean) => {
		if (next === paused) return;
		paused = next;
		onChange(next);
	};
	const hidden = () => host.document.visibilityState === "hidden";
	const check = () => {
		timer = undefined;
		const left = lastInput + idleMs - host.now();
		if (left > 0) timer = host.window.setTimeout(check, left);
		else set(true);
	};
	const wake = () => {
		lastInput = host.now();
		if (hidden()) return;
		set(false);
		if (timer === undefined) timer = host.window.setTimeout(check, idleMs);
	};
	const visibility = () => (hidden() ? set(true) : wake());
	// Capture: scrolling happens inside panes, and `scroll` does not bubble.
	const options = { capture: true, passive: true };
	for (const type of ACTIVITY_EVENTS) host.window.addEventListener(type, wake, options);
	host.document.addEventListener("visibilitychange", visibility);
	if (hidden()) set(true);
	else wake();
	return () => {
		for (const type of ACTIVITY_EVENTS) host.window.removeEventListener(type, wake, options);
		host.document.removeEventListener("visibilitychange", visibility);
		if (timer !== undefined) host.window.clearTimeout(timer);
	};
}
