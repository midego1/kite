import { isTypingInInput } from "@/components/shortcuts/use-hotkeys-utils";

/**
 * What can be seen while the startup screen covers the page: the screen's own buttons, the boot watchdog's box and a
 * modal dialog, which the browser draws above everything (the account notice, account-changed-notice.tsx).
 */
const ON_SCREEN = "[data-loading-overlay], #kite-boot-failure, dialog[open]";

/** Inputs that take no text: Enter or Space presses them, so they are controls like any button. */
const PRESSED_INPUTS = new Set(["button", "checkbox", "color", "file", "image", "radio", "range", "reset", "submit"]);

type StartupKey = Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey">;

/**
 * Whether the app must not get a key while the startup screen covers the page: every key but typing in a field.
 * Chords and Escape are Kite's in a field too.
 * @public Exercised by the unit tests.
 */
export function isHeldKey(event: StartupKey, typing: boolean): boolean {
	return !typing || event.ctrlKey || event.metaKey || event.key === "Escape";
}

/**
 * A field that takes text, where what is typed stays. A check box, a select list or a dropdown's trigger counts as
 * typing for page shortcuts (isTypingInInput) but is a control here: Enter and Space, which would press or open it
 * unseen, are stopped. The browser keeps the other keys, so arrows still move a native select list or radio.
 */
function takesText(target: EventTarget | null): boolean {
	if (!isTypingInInput(target)) return false;
	const { tagName, isContentEditable } = target as HTMLElement;
	if (tagName === "INPUT") return !PRESSED_INPUTS.has((target as HTMLInputElement).type);
	if (tagName === "TEXTAREA") return true;
	return isContentEditable || (target as HTMLElement).getAttribute("contenteditable") === "true";
}

/** Enter or Space on a control the screen hides, which the browser would press, with a modifier held or not. */
function pressesHiddenControl(event: KeyboardEvent, typing: boolean): boolean {
	if (typing || (event.key !== "Enter" && event.key !== " ")) return false;
	const target = event.target;
	// On the page itself there is nothing to press, and Space there is the browser's scroll key.
	if (!(target instanceof HTMLElement) || target === document.body || target === document.documentElement) return false;
	return !target.closest(ON_SCREEN);
}

/** Which physical key: `key` changes when Shift is let go first, as with the 3 of a `#`. */
function keyId(event: KeyboardEvent): string {
	return event.code || event.key;
}

/**
 * Keeps keys from a page nobody can see yet, until the returned function is called. It listens first, on the window
 * in the capture phase, so it covers every way a key is bound (useHotkeys, the list's own listeners, a dialog's
 * Escape), including ones added later. The browser's own keys keep their default.
 * A send that waits for a file removal holds keys the same way, while the composer takes no input.
 *
 * A key still down at that moment was pressed at the screen, not at the page: it stays held, repeats and all, until it
 * comes up, or a fresh press says that its release was never heard (the window lost the focus).
 */
export function holdStartupKeys(target: Window): () => void {
	const down = new Set<string>();
	let covered = true;
	const stop = () => {
		target.removeEventListener("keydown", hold, true);
		target.removeEventListener("keyup", hold, true);
	};
	function hold(event: KeyboardEvent) {
		const released = event.type === "keyup";
		if (covered) {
			if (released) down.delete(keyId(event));
			else down.add(keyId(event));
		} else {
			if (!down.has(keyId(event))) return;
			const freshPress = !released && !event.repeat;
			if (released || freshPress) down.delete(keyId(event));
			if (down.size === 0) stop();
			if (freshPress) return;
		}
		const typing = takesText(event.target);
		// Firefox presses a button when Space comes up, so both halves are cancelled.
		if (pressesHiddenControl(event, typing)) event.preventDefault();
		if (event.type === "keydown" && isHeldKey(event, typing)) event.stopImmediatePropagation();
	}
	target.addEventListener("keydown", hold, true);
	target.addEventListener("keyup", hold, true);
	return () => {
		covered = false;
		if (down.size === 0) stop();
	};
}
