"use client";

import { useEffect, type RefObject } from "react";

/** Closes the assistant's "Previous chats" menu on a press outside it and on Escape. */
export function useChatsMenuDismiss(menuRef: RefObject<HTMLDetailsElement | null>) {
	useEffect(() => {
		const closeMenu = (event: PointerEvent) => {
			if (menuRef.current && !menuRef.current.contains(event.target as Node)) menuRef.current.open = false;
		};
		const closeOnEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || !menuRef.current?.open) return;
			// Closing the menu uses the key up: the reader behind the panel must not close on it too.
			event.preventDefault();
			menuRef.current.open = false;
		};
		document.addEventListener("pointerdown", closeMenu);
		document.addEventListener("keydown", closeOnEscape);
		return () => {
			document.removeEventListener("pointerdown", closeMenu);
			document.removeEventListener("keydown", closeOnEscape);
		};
	}, [menuRef]);
}
