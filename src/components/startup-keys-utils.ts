import { isTypingInInput } from "@/components/shortcuts/use-hotkeys-utils";

/** What can be seen while the startup screen covers the page: the screen's own buttons and the boot watchdog's box. */
const ON_SCREEN = "[data-loading-overlay], #kite-boot-failure";

type StartupKey = Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey">;

/**
 * Whether the app must not get a key while the startup screen covers the page: every key but typing in a field.
 * Chords and Escape are Kite's in a field too.
 * @public Exercised by the unit tests.
 */
export function isHeldKey(event: StartupKey, typing: boolean): boolean {
	return !typing || event.ctrlKey || event.metaKey || event.key === "Escape";
}

/** Enter or Space on a control the screen hides, which the browser would press. */
function pressesHiddenControl(event: KeyboardEvent, typing: boolean): boolean {
	if (typing || event.ctrlKey || event.metaKey || (event.key !== "Enter" && event.key !== " ")) return false;
	const target = event.target;
	// On the page itself there is nothing to press, and Space there is the browser's scroll key.
	if (!(target instanceof HTMLElement) || target === document.body || target === document.documentElement) return false;
	return !target.closest(ON_SCREEN);
}

/**
 * Keeps keys from a page nobody can see yet, until the returned function is called. It listens first, on the window
 * in the capture phase, so it covers every way a key is bound (useHotkeys, the list's own listeners, a dialog's
 * Escape), including ones added later. The browser's own keys keep their default.
 */
export function holdStartupKeys(target: Window): () => void {
	const hold = (event: KeyboardEvent) => {
		const typing = isTypingInInput(event.target);
		// Firefox presses a button when Space comes up, so both halves are cancelled.
		if (pressesHiddenControl(event, typing)) event.preventDefault();
		if (event.type === "keydown" && isHeldKey(event, typing)) event.stopImmediatePropagation();
	};
	target.addEventListener("keydown", hold, true);
	target.addEventListener("keyup", hold, true);
	return () => {
		target.removeEventListener("keydown", hold, true);
		target.removeEventListener("keyup", hold, true);
	};
}
