"use client";

import { useSidebar } from "@/components/sidebar-state";
import { useGlassInbox } from "./use-glass-inbox";

let waiting: (() => void) | null = null;

/** Called by the drawer once it has closed and given focus back to its menu button. */
export function runDrawerHandoff() {
	const action = waiting;
	waiting = null;
	action?.();
}

/**
 * For an item in the rail that opens something over the page. The glass drawer is modal and above everything else, so
 * it closes first, and the action runs after the focus return that would otherwise take focus away from what opened.
 */
export function useDrawerHandoff() {
	const { mobile, setMobileOpen } = useSidebar();
	const glass = useGlassInbox();
	return (action: () => void) => {
		if (!glass || !mobile) return action();
		waiting = action;
		setMobileOpen(false);
	};
}
