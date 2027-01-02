import type { ShortcutDefinition } from "./types";

const MODIFIER_KEYS = new Set(["shift", "control", "alt", "meta", "altgraph", "capslock", "os"]);

export function isTypingInInput(target: EventTarget | null): boolean {
	if (!target || !(target instanceof HTMLElement)) return false;
	const tagName = target.tagName.toUpperCase();
	const isInputOrTextarea = tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT";
	const isContentEditable = target.isContentEditable || target.getAttribute("contenteditable") === "true";
	// A Select trigger is a button with role="combobox" that types ahead through its options, as a native
	// select does, so its keys belong to it.
	const isCombobox = target.getAttribute("role") === "combobox";
	return isInputOrTextarea || isContentEditable || isCombobox;
}

/**
 * Whether a key press is not for page shortcuts at all: a modifier on its own (Shift before `!`, for example), which
 * is not a step of a key sequence, or an Escape that a popup has already taken to close itself. Several shortcut
 * listeners share a press, so one that another of them has claimed is not spent.
 */
export function isSpentKey(event: Pick<KeyboardEvent, "key" | "defaultPrevented">, claimedByShortcut = false): boolean {
	if (MODIFIER_KEYS.has(event.key.toLowerCase())) return true;
	return event.key === "Escape" && event.defaultPrevented && !claimedByShortcut;
}

/**
 * The page shortcut for an Escape pressed in a field, unless the field has already used that press, such as the
 * reply that Escape folds away.
 */
export function findFieldEscape(
	event: Pick<KeyboardEvent, "key" | "defaultPrevented">,
	shortcuts: ShortcutDefinition[],
	claimedByShortcut = false,
): ShortcutDefinition | undefined {
	if (event.key !== "Escape" || isSpentKey(event, claimedByShortcut)) return undefined;
	return shortcuts.find(({ key }) => ["escape", "esc"].includes(key.toLowerCase()));
}

/** A single printable character that is not a letter or digit, such as `#`, `/` or `€`. */
function isTypedSymbol(key: string): boolean {
	return [...key].length === 1 && !/[\p{L}\p{N}\s]/u.test(key);
}

/**
 * Whether a key press is a browser or OS chord (Cmd+C, Ctrl+F, Alt+F) that page shortcuts must leave alone, so
 * its key never fires a one-key shortcut or starts a sequence. A symbol typed with Alt is not a chord: Windows
 * reports AltGr as Ctrl+Alt, and AltGr+3 types `#` on French AZERTY just as Option+3 does on a British Mac.
 */
export function isBrowserChord(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey">): boolean {
	if (event.metaKey) return true;
	if (!event.ctrlKey && !event.altKey) return false;
	return !(event.altKey && isTypedSymbol(event.key));
}

/**
 * The Cmd/Ctrl shortcut a chord presses, such as `p` with `["meta", "ctrl"]` for either. Alt never matches, and
 * Shift only when the shortcut asks for it, so Ctrl+Shift+P (a new private window in Firefox) stays the browser's.
 */
export function findChordMatch(
	event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
	shortcuts: readonly ShortcutDefinition[],
): ShortcutDefinition | undefined {
	if (event.altKey || !(event.metaKey || event.ctrlKey)) return undefined;
	const key = event.key.toLowerCase();
	return shortcuts.find((shortcut) => {
		const modifiers = shortcut.modifiers ?? [];
		if (shortcut.key.toLowerCase() !== key || modifiers.includes("alt")) return false;
		if (event.shiftKey !== modifiers.includes("shift")) return false;
		const wantsMeta = modifiers.includes("meta");
		const wantsCtrl = modifiers.includes("ctrl");
		if (wantsMeta && wantsCtrl) return event.metaKey || event.ctrlKey;
		return wantsMeta ? event.metaKey && !event.ctrlKey : wantsCtrl && event.ctrlKey && !event.metaKey;
	});
}

/**
 * The shortcut the recent keys complete. A multi-key sequence such as `g i` matches when it ends the
 * buffer, so a stray key pressed just before it does not spoil it; a single key matches only when it is
 * the whole buffer, so the last key of an unfinished sequence does not trigger a one-key shortcut.
 */
export function findSequenceMatch(
	buffer: readonly string[],
	shortcuts: readonly ShortcutDefinition[],
): ShortcutDefinition | undefined {
	const last = buffer.length === 1 ? 1 : buffer.length - 1;
	for (let start = 0; start < last; start++) {
		const sequence = buffer.slice(start).join(" ");
		const match = shortcuts.find((shortcut) => shortcut.key.toLowerCase() === sequence);
		if (match) return match;
	}
	return undefined;
}

/** How long a sequence such as `g i` waits for its next key. */
const SEQUENCE_GAP_MS = 800;

/**
 * The recent keys of the page, shared by every shortcut listener on it. Each listener asks for the keys of the
 * press it handles and every one of them gets the same answer for one press, so a sequence another listener
 * binds (`g f` in the shortcuts provider) is seen by the reader too, whose own `f` must then stay quiet.
 */
export function createSequenceTracker(gapMs = SEQUENCE_GAP_MS) {
	let keys: string[] = [];
	let lastAt = Number.NEGATIVE_INFINITY;
	const answered = new WeakMap<object, string[]>();
	return {
		keysFor(event: object, key: string, now: number): string[] {
			const known = answered.get(event);
			if (known) return known;
			keys = now - lastAt > gapMs ? [key] : [...keys, key].slice(-4);
			lastAt = now;
			answered.set(event, keys);
			return keys;
		},
		/** Starts over from the next press; the press being handled keeps its keys for every listener. */
		reset() {
			keys = [];
			lastAt = Number.NEGATIVE_INFINITY;
		},
	};
}

/** A sequence of two or more keys that these recent keys complete (never a single key). */
export function findCompletedSequence(
	buffer: readonly string[],
	shortcuts: readonly ShortcutDefinition[],
): ShortcutDefinition | undefined {
	return buffer.length > 1 ? findSequenceMatch(buffer, shortcuts) : undefined;
}
