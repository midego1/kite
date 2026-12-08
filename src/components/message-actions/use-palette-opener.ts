"use client";

import { useRef } from "react";
import { useShortcuts } from "@/components/shortcuts";

/**
 * Opens the command palette from a menu. Focus goes to the menu's trigger first, which is where the palette gives it
 * back when it closes, and the closing menu must then leave focus alone.
 */
export function usePaletteOpener(closeMenu: () => void) {
	const { openCommandPalette } = useShortcuts();
	const triggerRef = useRef<HTMLButtonElement>(null);
	const opening = useRef(false);
	return {
		triggerRef,
		open: () => {
			opening.current = true;
			triggerRef.current?.focus();
			closeMenu();
			openCommandPalette();
		},
		onMenuCloseAutoFocus: (event: Event) => {
			if (!opening.current) return;
			opening.current = false;
			event.preventDefault();
		},
	};
}
