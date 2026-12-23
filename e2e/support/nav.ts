import type { Page } from "@playwright/test";
import { askOneByOne } from "./helpers";

/** Opens the mail menu's "More" section (Archived, Spam, Trash, Screener, For you) before the page loads. */
export async function openNavMore(page: Page): Promise<void> {
	await page.addInitScript(() => localStorage.setItem("kite:nav:more-open", "true"));
}

/** Opens the mail menu's "Folders" section (the user's own folders) before the page loads. */
export async function openNavFolders(page: Page): Promise<void> {
	await page.addInitScript(() => localStorage.setItem("kite:nav:folders-section-open", "true"));
}

/** The glass design's menu at full width, as someone left it who widened it from its strip, before the page loads. */
export async function widenGlassRail(page: Page): Promise<void> {
	await page.addInitScript(() => localStorage.setItem("kite-glass-rail-minimal", "false"));
}

/**
 * Keyboard shortcuts off for this page: the palette has no key and "More" lists the assistant and the module pages that
 * have no row of their own (Booking, Money Watch). The preference is part of the session answer, so call this before the
 * page loads.
 */
export async function turnShortcutsOff(page: Page): Promise<void> {
	await askOneByOne(page);
	await page.route("**/api/auth/me", async (route) => {
		const response = await route.fetch();
		const session = await response.json();
		if (session.user) session.user.keyboardShortcutsEnabled = false;
		await route.fulfill({ response, json: session });
	});
}
