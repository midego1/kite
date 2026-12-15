"use client";

import { useSidebar } from "@/components/sidebar-state";
import { holdDrawerHandoff } from "./drawer-handoff-utils";
import { useGlass } from "./use-glass-inbox";

/**
 * For an item in the rail that opens something over the page. The glass drawer is modal and above everything else, so
 * it closes first, and the action runs after the focus return that would otherwise take focus away from what opened.
 */
export function useDrawerHandoff() {
	const { mobile, setMobileOpen } = useSidebar();
	const glass = useGlass();
	return (action: () => void) => {
		if (!glass || !mobile) return action();
		holdDrawerHandoff(action);
		setMobileOpen(false);
	};
}
