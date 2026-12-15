"use client";

import { usePathname } from "next/navigation";
import { useEffect, useLayoutEffect } from "react";
import {
	applyStyle,
	applyTheme,
	readStylePreference,
	readThemePreference,
	STYLE_CHANGED_EVENT,
	THEME_CHANGED_EVENT,
} from "@/components/theme-utils";
import { applyStoredAppearancePreferences } from "@/components/appearance-preferences";
import { LAYOUT_PREFERENCES_APPLIED_EVENT } from "@/components/layout-preferences-utils";
import { applyStoredInboxDesign } from "@/components/inbox-design-utils";

// Keeps the html class, style and inbox design in step with the saved preferences and, for "system", with the OS setting.
export function ThemeSync() {
	const pathname = usePathname();
	// The glass design is for the mail views only, so a navigation can turn it on or off; before paint.
	useLayoutEffect(() => {
		applyStoredInboxDesign(pathname);
	}, [pathname]);
	useEffect(() => {
		const media = window.matchMedia("(prefers-color-scheme: dark)");
		const sync = () => {
			applyTheme(readThemePreference());
			applyStyle(readStylePreference());
			applyStoredAppearancePreferences();
			applyStoredInboxDesign();
		};
		sync();
		media.addEventListener("change", sync);
		window.addEventListener(THEME_CHANGED_EVENT, sync);
		window.addEventListener(STYLE_CHANGED_EVENT, sync);
		// The account's font or inbox design arrived from the server (`layout-preferences-client.ts`).
		window.addEventListener(LAYOUT_PREFERENCES_APPLIED_EVENT, sync);
		window.addEventListener("storage", sync);
		return () => {
			media.removeEventListener("change", sync);
			window.removeEventListener(THEME_CHANGED_EVENT, sync);
			window.removeEventListener(STYLE_CHANGED_EVENT, sync);
			window.removeEventListener(LAYOUT_PREFERENCES_APPLIED_EVENT, sync);
			window.removeEventListener("storage", sync);
		};
	}, []);
	return null;
}
