"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { SKY_MOTION_PREFERENCE } from "@/components/appearance-preferences";
import { useAppearancePreference } from "@/components/use-appearance-preference";
import { skyMoves, watchSkyActivity } from "./sky-motion-utils";

/** Kite's phone breakpoint, and a phone held in landscape. */
const PHONE_QUERY = "(max-width: 767px), (pointer: coarse) and (max-height: 500px)";
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
const REDUCED_DATA_QUERY = "(prefers-reduced-data: reduce)";

function useMediaQuery(query: string): boolean {
	const subscribe = useCallback(
		(onChange: () => void) => {
			const media = window.matchMedia(query);
			media.addEventListener("change", onChange);
			return () => media.removeEventListener("change", onChange);
		},
		[query],
	);
	return useSyncExternalStore(
		subscribe,
		() => window.matchMedia(query).matches,
		() => false,
	);
}

/** Whether the sky drifts at all on this device, and whether it is holding still for now (scroll, hidden tab, idle). */
export function useSkyMotion(): { moves: boolean; paused: boolean } {
	const [preference] = useAppearancePreference(SKY_MOTION_PREFERENCE);
	const phone = useMediaQuery(PHONE_QUERY);
	const reducedMotion = useMediaQuery(REDUCED_MOTION_QUERY);
	const reducedData = useMediaQuery(REDUCED_DATA_QUERY);
	const saveData =
		reducedData ||
		(typeof navigator !== "undefined" &&
			(navigator as { connection?: { saveData?: boolean } }).connection?.saveData === true);
	const moves = skyMoves({ preference, phone, saveData, reducedMotion });
	const [paused, setPaused] = useState(false);
	useEffect(() => {
		if (!moves) return;
		return watchSkyActivity({ window, document, now: () => performance.now() }, setPaused);
	}, [moves]);
	return { moves, paused };
}
