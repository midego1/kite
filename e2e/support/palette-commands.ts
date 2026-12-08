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

/** What the open message offers while AI may read it. */
export const AI_MESSAGE_COMMANDS = [
	"Summarize conversation",
	"Summarize message",
	"Summarize this message",
	"Translate",
];

/**
 * The palette is open on the open message's commands and none of them is one of `titles`. Summarize and Translate
 * come from the reader's summary state, so this waits for it: an absence checked earlier would prove nothing.
 */
export async function expectNoPaletteCommand(page: Page, ...titles: string[]) {
	await expect(page.locator("[data-summary-announcement]")).toHaveAttribute("data-summary-state", "loaded", {
		timeout: 30_000,
	});
	const search = await openPalette(page);
	// "Show original" is offered for every open message: once it is listed, the message's commands are in.
	await expect(paletteCommand(page, "Show original")).toBeVisible();
	for (const title of titles) await expect(paletteCommand(page, title)).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(search).toHaveCount(0);
}
