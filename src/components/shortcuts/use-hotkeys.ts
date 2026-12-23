"use client";

import { useLayoutEffect, useRef } from "react";
import type { ShortcutDefinition } from "./types";
import {
	createSequenceTracker,
	findChordMatch,
	findCompletedSequence,
	findFieldEscape,
	findSequenceMatch,
	isBrowserChord,
	isSpentKey,
} from "./use-hotkeys-utils";

/** Where bare-key shortcuts never fire; mark other areas that own their keys with `data-shortcuts-off`. */
const SHORTCUT_FREE_ZONES =
	'[role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"], [role="listbox"], [data-shortcuts-off]';

/** Presses a shortcut has already acted on, which every other listener may still act on too. */
const claimedByShortcut = new WeakSet<KeyboardEvent>();

/** The page's recent keys, one sequence for every listener, so all of them know when `g f` is being typed. */
const sequences = createSequenceTracker();

/** The shortcuts of every listener that is on, so a listener can tell that a press finishes another's sequence. */
const listening = new Set<{ current: ShortcutDefinition[] }>();

function claim(event: KeyboardEvent) {
	claimedByShortcut.add(event);
	event.preventDefault();
}

interface UseHotkeysOptions {
	enabled?: boolean;
}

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

/** An extra Shift is refused only where a shortcut asks for that: `?`, `#` and `!` are typed with Shift. */
function matchShift(e: KeyboardEvent, shortcut: ShortcutDefinition): boolean {
	if (shortcut.modifiers?.includes("shift")) return e.shiftKey;
	return !(shortcut.unshifted && e.shiftKey);
}

function matchModifiers(e: KeyboardEvent, shortcut: ShortcutDefinition): boolean {
	const requiresCtrl = shortcut.modifiers?.includes("ctrl");
	const requiresMeta = shortcut.modifiers?.includes("meta");
	const requiresAlt = shortcut.modifiers?.includes("alt");

	const hasCtrl = e.ctrlKey;
	const hasMeta = e.metaKey;
	const hasAlt = e.altKey;

	if (requiresCtrl && requiresMeta) {
		if (!hasCtrl && !hasMeta) return false;
	} else if (requiresCtrl && !hasCtrl) {
		return false;
	} else if (requiresMeta && !hasMeta) {
		return false;
	}

	if (requiresAlt && !hasAlt) return false;
	if (!matchShift(e, shortcut)) return false;

	if (!requiresCtrl && !requiresMeta && (hasCtrl || hasMeta)) return false;
	if (!requiresAlt && hasAlt) return false;

	return true;
}

/**
 * Whether the press finishes a sequence another listener binds (g then f goes to Drive): that listener acts on it,
 * and a single key of this one (the reader's f, Forward) must not.
 */
function finishesAnotherSequence(
	event: KeyboardEvent,
	keys: readonly string[],
	own: { current: ShortcutDefinition[] },
): boolean {
	for (const other of listening) {
		if (other === own) continue;
		const theirs = findCompletedSequence(keys, other.current);
		if (theirs && matchModifiers(event, theirs)) return true;
	}
	return false;
}

export function useHotkeys(shortcuts: ShortcutDefinition[], options: UseHotkeysOptions = { enabled: true }) {
	const shortcutsRef = useRef<ShortcutDefinition[]>(shortcuts);

	// Layout effects: the keys work from the moment what they act on is on screen. A passive effect may run after the
	// browser has painted the messages, and a key pressed in between would be lost.
	useLayoutEffect(() => {
		shortcutsRef.current = shortcuts;
	}, [shortcuts]);

	useLayoutEffect(() => {
		if (options.enabled === false) return;
		listening.add(shortcutsRef);

		const handleKeyDown = (e: KeyboardEvent) => {
			const isInput = isTypingInInput(e.target);
			const key = e.key.toLowerCase();

			// Always allow Cmd+K / Ctrl+K, unless a field has taken the press for itself (Insert link in the editor).
			if ((e.metaKey || e.ctrlKey) && key === "k") {
				if (e.defaultPrevented) return;
				const cmdK = shortcutsRef.current.find(
					(s) => s.key.toLowerCase() === "k" && (s.modifiers?.includes("meta") || s.modifiers?.includes("ctrl")),
				);
				if (cmdK) {
					e.preventDefault();
					cmdK.action();
					return;
				}
			}

			if (isInput) {
				findFieldEscape(e, shortcutsRef.current, claimedByShortcut.has(e))?.action();
				return;
			}

			if (isSpentKey(e, claimedByShortcut.has(e))) return;

			// Sequences match on bare keys, so the `g` of Cmd+G must not start `g i`.
			if (isBrowserChord(e)) {
				sequences.reset();
				// A page may claim a Cmd/Ctrl chord outright (the reader's Cmd/Ctrl+P), outside dialogs and menus.
				const chord = findChordMatch(e, shortcutsRef.current);
				if (chord && !(e.target instanceof HTMLElement && e.target.closest(SHORTCUT_FREE_ZONES))) {
					e.preventDefault();
					chord.action();
				}
				return;
			}

			// Bare keys inside a dialog, menu, listbox or the composer belong to it: `e` on a focused button there
			// must not archive the message behind it.
			if (e.target instanceof HTMLElement && e.target.closest(SHORTCUT_FREE_ZONES)) return;

			const keys = sequences.keysFor(e, key, Date.now());
			const sequenceMatch = findSequenceMatch(keys, shortcutsRef.current);

			if (sequenceMatch && matchModifiers(e, sequenceMatch)) {
				claim(e);
				sequences.reset();
				sequenceMatch.action();
				return;
			}

			if (finishesAnotherSequence(e, keys, shortcutsRef)) return;

			const singleMatch = shortcutsRef.current.find((s) => {
				if (s.key === "?" && e.key === "?") return true;
				if (s.key === "/" && e.key === "/") return true;
				if (s.key === "#" && e.key === "#") return true;

				if (s.key.toLowerCase() !== key) return false;
				return matchModifiers(e, s);
			});

			if (singleMatch) {
				claim(e);
				sequences.reset();
				singleMatch.action();
			}
		};

		window.addEventListener("keydown", handleKeyDown);
		return () => {
			window.removeEventListener("keydown", handleKeyDown);
			listening.delete(shortcutsRef);
		};
	}, [options.enabled]);
}
