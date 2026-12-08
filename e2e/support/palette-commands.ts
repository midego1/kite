import { expect, type Page } from "@playwright/test";
import { openPalette } from "./module-flows";

/** A command palette row, by its title. */
export const paletteCommand = (page: Page, title: string) =>
	page
		.getByRole("listbox", { name: "Results" })
		.getByRole("option")
		.filter({ has: page.locator("[data-palette-title]").getByText(title, { exact: true }) });

/** Runs a command from the palette (Ctrl+K), where the reader's actions that are not in its menus live. */
export async function runPaletteCommand(page: Page, title: string) {
	const search = await openPalette(page);
	await paletteCommand(page, title).click();
	await expect(search).toHaveCount(0);
}

/** The palette is open on the open message's commands and none of them is `title`. */
export async function expectNoPaletteCommand(page: Page, title: string) {
	const search = await openPalette(page);
	// "Show original" is offered for every open message: once it is listed, so is everything else.
	await expect(paletteCommand(page, "Show original")).toBeVisible();
	await expect(paletteCommand(page, title)).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(search).toHaveCount(0);
}
