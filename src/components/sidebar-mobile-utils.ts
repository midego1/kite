"use client";

import { useSyncExternalStore } from "react";
import { PHONE_SHELL_VIEWPORT_QUERY } from "./fold-posture-utils";

const mobileQuery = PHONE_SHELL_VIEWPORT_QUERY;
/** In the glass design the rail is a drawer below this width: list and reader need the room. */
const drawerQuery = "(max-width: 1023px)";
/** Under this width the glass design draws its columns narrower. */
const compactQuery = "(max-width: 1199px)";

export function isMobileViewport(): boolean {
	return window.matchMedia(mobileQuery).matches;
}

export function useIsMobile(): boolean {
	return useSyncExternalStore(
		(onChange) => {
			const media = window.matchMedia(mobileQuery);
			media.addEventListener("change", onChange);
			return () => media.removeEventListener("change", onChange);
		},
		isMobileViewport,
		() => false,
	);
}

export function useIsDrawerWidth(): boolean {
	return useSyncExternalStore(
		(onChange) => {
			const media = window.matchMedia(drawerQuery);
			media.addEventListener("change", onChange);
			return () => media.removeEventListener("change", onChange);
		},
		() => window.matchMedia(drawerQuery).matches,
		() => false,
	);
}

export function useIsCompactWidth(): boolean {
	return useSyncExternalStore(
		(onChange) => {
			const media = window.matchMedia(compactQuery);
			media.addEventListener("change", onChange);
			return () => media.removeEventListener("change", onChange);
		},
		() => window.matchMedia(compactQuery).matches,
		() => false,
	);
}
