import type { Locator, Page } from "@playwright/test";

/** The reply composer docked in the reader, not the floating window. */
export function dockedComposer(page: Page): Locator {
	return page.getByRole("main").locator('[data-compose-sheet="inline"]');
}

/** Opens the composer's formatting row (the Aa button), which this browser then remembers. */
export async function openFormatting(scope: Page | Locator): Promise<void> {
	const toggle = scope.getByRole("button", { name: "Formatting", exact: true });
	if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
}

/** Picks Pop out or the modal window from the composer header's ⋯ menu. */
export async function chooseWindowOption(
	scope: Page | Locator,
	name: "Pop out composer" | "Open composer as modal" | "Restore floating composer",
): Promise<void> {
	await scope.getByRole("button", { name: "Window options" }).click();
	const page = "page" in scope ? scope.page() : scope;
	await page.getByRole("menuitem", { name }).click();
}
