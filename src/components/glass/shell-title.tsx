"use client";

import { useLayoutEffect, useSyncExternalStore } from "react";

// A phone's header has room for the page's title, which saves the list below it a line. The list says what it is
// called; the header, further up the tree, draws it.
let title: string | null = null;
const listeners = new Set<() => void>();

function setTitle(next: string | null) {
	if (next === title) return;
	title = next;
	for (const listener of listeners) listener();
}

function subscribe(onChange: () => void) {
	listeners.add(onChange);
	return () => void listeners.delete(onChange);
}

/** Puts `next` in the phone's header while this component is on screen; null leaves the header empty. */
export function useShellTitle(next: string | null) {
	useLayoutEffect(() => {
		setTitle(next);
		return () => setTitle(null);
	}, [next]);
}

/** The title in the phone's header. For the eye: the page has a heading of its own. */
export function ShellTitle() {
	const shown = useSyncExternalStore(
		subscribe,
		() => title,
		() => null,
	);
	return (
		<span aria-hidden="true" className="ui-shell-title min-w-0 flex-1 truncate">
			{shown}
		</span>
	);
}
