"use client";

import { useRef } from "react";
import { useShortcuts } from "@/components/shortcuts";

/**
 * Opens the command palette from a menu, once the menu has closed: the palette gives focus back to whatever had it
 * when it opened, which must be the menu's trigger. The trigger is read only then, because closing the menu wraps it
 * in its tooltip again, which draws a new button.
 */
export function usePaletteOpener(closeMenu: () => void) {
	const { openCommandPalette } = useShortcuts();
	const triggerRef = useRef<HTMLButtonElement>(null);
	const opening = useRef(false);
	return {
		triggerRef,
		open: () => {
			opening.current = true;
			closeMenu();
		},
		onMenuCloseAutoFocus: (event: Event) => {
			if (!opening.current) return;
			opening.current = false;
			event.preventDefault();
			triggerRef.current?.focus();
			openCommandPalette();
		},
	};
}
