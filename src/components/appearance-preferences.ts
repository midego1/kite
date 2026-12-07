// No "use client" and no React hooks: the root layout (a Server Component) imports
// appearanceBootstrapScript as a plain string. The hook lives in use-appearance-preference.ts.

import { FONT_ASSETS, FONT_LINK_ATTRIBUTE, fontAsset } from "@/components/font-assets-utils";
import { FOLD_LAYOUT_STORAGE_KEY, type FoldLayoutPreference } from "@/components/fold-posture-utils";
import type { LayoutPreferences } from "@/lib/preferences/layout-types";

export type AppearancePreference<T extends string> = {
	storageKey: string;
	/** Attribute on <html> as `data-<attribute>`; the default value removes it. */
	attribute: string;
	defaultValue: T;
	options: { value: T; label: string }[];
	/** Values that are self-hosted fonts (`FONT_ASSETS`): the bootstrap script preloads a chosen one. */
	assets?: boolean;
	/** Saved to the account as this layout choice as well (`/api/settings/layout`), so it follows the user. */
	layoutKey?: keyof LayoutPreferences;
};

export type FontPreference = "auto" | "manrope" | "geist" | "inter" | "system" | "opendyslexic";
export type TextSizePreference = "small" | "default" | "large" | "larger";
export type { FoldLayoutPreference };

export const APPEARANCE_CHANGED_EVENT = "kite:appearance-changed";

/** How the mail panes follow a foldable device; the posture itself is detected live in use-fold-posture.ts. */
export const FOLD_LAYOUT_PREFERENCE: AppearancePreference<FoldLayoutPreference> = {
	storageKey: FOLD_LAYOUT_STORAGE_KEY,
	attribute: "fold-layout",
	defaultValue: "auto",
	options: [
		{ value: "auto", label: "Auto (follow the device)" },
		{ value: "single", label: "Always single pane" },
		{ value: "two", label: "Always two panes" },
	],
};

export const FONT_PREFERENCE: AppearancePreference<FontPreference> = {
	storageKey: "kite-font",
	attribute: "font",
	defaultValue: "auto",
	assets: true,
	layoutKey: "font",
	options: [
		{ value: "auto", label: "Match style" },
		{ value: "manrope", label: "Manrope" },
		{ value: "geist", label: "Geist" },
		{ value: "inter", label: "Inter" },
		{ value: "system", label: "System font" },
		{ value: "opendyslexic", label: "Dyslexia-friendly (OpenDyslexic)" },
	],
};

export type EmailFontPreference = "original" | "reader";

/**
 * Whether a dyslexia-friendly Font also replaces the fonts of HTML mail in the reader. Plain-text mail and
 * Kite's own text use the chosen font either way; without a dyslexia-friendly font this has no effect.
 */
export const EMAIL_FONT_PREFERENCE: AppearancePreference<EmailFontPreference> = {
	storageKey: "kite-email-font",
	attribute: "email-font",
	defaultValue: "original",
	layoutKey: "emailFont",
	options: [
		{ value: "original", label: "The email's own fonts" },
		{ value: "reader", label: "Dyslexia-friendly font" },
	],
};

export type FontScopePreference = "text" | "everywhere";

/**
 * Where a dyslexia-friendly Font applies. "Text only" (the default, so an existing choice of the font keeps
 * the interface as it was) sets mail, the composer, the message list's text lines, thread summaries and
 * assistant replies in it (`.reading-text` and `.reading-font` in globals.css); "Everywhere" also sets the
 * interface in it. Without a dyslexia-friendly font this has no effect.
 */
export const FONT_SCOPE_PREFERENCE: AppearancePreference<FontScopePreference> = {
	storageKey: "kite-font-scope",
	attribute: "font-scope",
	defaultValue: "text",
	layoutKey: "fontScope",
	options: [
		{ value: "text", label: "Text only (recommended)" },
		{ value: "everywhere", label: "Everywhere" },
	],
};

/** True for the Font value that loads the self-hosted dyslexia-friendly font. */
export function isDyslexiaFont(value: string | null | undefined): boolean {
	return fontAsset(value) !== undefined;
}

export const TEXT_SIZE_PREFERENCE: AppearancePreference<TextSizePreference> = {
	storageKey: "kite-text-size",
	attribute: "text-size",
	defaultValue: "default",
	options: [
		{ value: "small", label: "Small" },
		{ value: "default", label: "Default" },
		{ value: "large", label: "Large" },
		{ value: "larger", label: "Larger" },
	],
};

export type AssistantLayoutPreference = "sidebar" | "floating";

export const ASSISTANT_LAYOUT_PREFERENCE: AppearancePreference<AssistantLayoutPreference> = {
	storageKey: "kite-assistant-layout",
	attribute: "assistant-layout",
	defaultValue: "sidebar",
	options: [
		{ value: "sidebar", label: "Side panel" },
		{ value: "floating", label: "Chat window" },
	],
};

export type AssistantStepsPreference = "live" | "collapsed" | "hidden";

export const ASSISTANT_STEPS_PREFERENCE: AppearancePreference<AssistantStepsPreference> = {
	storageKey: "kite-assistant-steps",
	attribute: "assistant-steps",
	defaultValue: "live",
	options: [
		{ value: "live", label: "Show while working" },
		{ value: "collapsed", label: "Collapsed" },
		{ value: "hidden", label: "Hidden" },
	],
};

export type AssistantDetailPreference = "minimal" | "emails" | "full";

export const ASSISTANT_DETAIL_PREFERENCE: AppearancePreference<AssistantDetailPreference> = {
	storageKey: "kite-assistant-detail",
	attribute: "assistant-detail",
	defaultValue: "emails",
	options: [
		{ value: "minimal", label: "Step names only" },
		{ value: "emails", label: "Steps and emails" },
		{ value: "full", label: "Everything" },
	],
};

export type ListSummariesPreference = "summaries" | "previews";

/** One-line AI summaries in the message list, where a mailbox has them: per browser, on by default. */
export const LIST_SUMMARIES_PREFERENCE: AppearancePreference<ListSummariesPreference> = {
	storageKey: "kite-list-summaries",
	attribute: "list-summaries",
	defaultValue: "summaries",
	options: [
		{ value: "summaries", label: "AI summaries" },
		{ value: "previews", label: "Previews" },
	],
};

export type SkyMotionPreference = "auto" | "on" | "off";

/**
 * Whether the sky behind the glass inbox design drifts (`src/components/glass/`): per browser, because the default
 * depends on the device (still on phones and when the browser asks to save data).
 */
export const SKY_MOTION_PREFERENCE: AppearancePreference<SkyMotionPreference> = {
	storageKey: "kite-sky-motion",
	attribute: "sky-motion",
	defaultValue: "auto",
	options: [
		{ value: "auto", label: "Automatic (still on phones)" },
		{ value: "on", label: "On" },
		{ value: "off", label: "Off" },
	],
};

export const APPEARANCE_PREFERENCES = [
	FONT_PREFERENCE,
	FONT_SCOPE_PREFERENCE,
	TEXT_SIZE_PREFERENCE,
	EMAIL_FONT_PREFERENCE,
	FOLD_LAYOUT_PREFERENCE,
] as const;

function isOption<T extends string>(preference: AppearancePreference<T>, value: unknown): value is T {
	return preference.options.some((option) => option.value === value);
}

export function readAppearancePreference<T extends string>(preference: AppearancePreference<T>): T {
	if (typeof window === "undefined") return preference.defaultValue;
	try {
		const saved = localStorage.getItem(preference.storageKey);
		return isOption(preference, saved) ? saved : preference.defaultValue;
	} catch {
		return preference.defaultValue;
	}
}

export function applyAppearancePreference<T extends string>(preference: AppearancePreference<T>, value: T): void {
	if (typeof document === "undefined") return;
	const root = document.documentElement;
	if (value === preference.defaultValue) root.removeAttribute(`data-${preference.attribute}`);
	else root.setAttribute(`data-${preference.attribute}`, value);
}

export function saveAppearancePreference<T extends string>(preference: AppearancePreference<T>, value: T): void {
	try {
		if (value === preference.defaultValue) localStorage.removeItem(preference.storageKey);
		else localStorage.setItem(preference.storageKey, value);
	} catch {
		// Storage can be unavailable in private windows; the choice still applies for this page.
	}
	applyAppearancePreference(preference, value);
	window.dispatchEvent(new CustomEvent(APPEARANCE_CHANGED_EVENT));
}

export function applyStoredAppearancePreferences(): void {
	for (const preference of APPEARANCE_PREFERENCES) {
		applyAppearancePreference<string>(preference, readAppearancePreference<string>(preference));
	}
}

/**
 * Runs in <head> before paint, mirroring applyStoredAppearancePreferences. The faces of a self-hosted font
 * are declared in globals.css; a chosen one gets a preload of its regular weight here, so the first frame
 * is already set in it. Nothing is added for any other value.
 */
export const appearanceBootstrapScript = `(() => {
	try {
		const prefs = ${JSON.stringify(
			APPEARANCE_PREFERENCES.map((preference) => ({
				key: preference.storageKey,
				attribute: preference.attribute,
				fallback: preference.defaultValue,
				values: preference.options.map((option) => option.value),
				assets: preference.assets ? FONT_ASSETS : undefined,
			})),
		)};
		for (const pref of prefs) {
			const saved = localStorage.getItem(pref.key);
			if (!saved || saved === pref.fallback || !pref.values.includes(saved)) continue;
			document.documentElement.setAttribute("data-" + pref.attribute, saved);
			const asset = pref.assets && pref.assets[saved];
			if (!asset) continue;
			const preload = document.createElement("link");
			preload.rel = "preload";
			preload.setAttribute("as", "font");
			preload.type = "font/woff2";
			preload.crossOrigin = "anonymous";
			preload.href = asset.preload;
			preload.setAttribute(${JSON.stringify(FONT_LINK_ATTRIBUTE)}, saved);
			document.head.append(preload);
		}
	} catch {}
})();`;

/**
 * The All mailboxes view (JSON through useStoredState): whether it is on, the mailboxes its
 * filter hides (so a new mailbox shows up by default), and the From last used to write a new
 * message from it. Kept per browser like the rest of this file; nothing is stored on the server.
 */
// The keys live in mailbox-provider-utils.ts, next to their only readers, so this file stays out of the
// mail views' shared client chunks: `kite-all-mailboxes`, `kite-all-mailboxes-hidden` and
// `kite-compose-last-from`.
