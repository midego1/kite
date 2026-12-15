import { expect, type Page } from "@playwright/test";
import { openPalette } from "./module-flows";
import { expectSelectValue } from "./select";

const SETTINGS = {
	"reading-pane": "Reading pane",
	density: "Density",
	direction: "Direction",
	language: "Language",
} as const;
export type LayoutSetting = keyof typeof SETTINGS;

/** The reading pane and density choices by their English names. */
const CHOICES = {
	"No split": ["reading-pane", "none"],
	"Right of inbox": ["reading-pane", "right"],
	"Below inbox": ["reading-pane", "below"],
	Default: ["density", "default"],
	Comfortable: ["density", "comfortable"],
	Compact: ["density", "compact"],
} satisfies Record<string, [LayoutSetting, string]>;
export type LayoutChoice = keyof typeof CHOICES;

/**
 * Changes a display choice from the command palette, which keeps the page as it is. Rows are found by their id and
 * the English name still matches them as a keyword, so this works in every interface language.
 */
export async function chooseFromPalette(page: Page, setting: LayoutSetting, value: string): Promise<void> {
	const search = await openPalette(page);
	await search.fill(SETTINGS[setting]);
	await page.locator(`[data-palette-item="display:${setting}"]`).click();
	await page.locator(`[data-palette-item="display:${setting}:${value}"]`).click();
	await expect(search).toHaveCount(0);
}

export function chooseLayout(page: Page, name: LayoutChoice): Promise<void> {
	const [setting, value] = CHOICES[name] as [LayoutSetting, string];
	return chooseFromPalette(page, setting, value);
}

/** Reads the choices back on Settings, Appearance, then returns to the page it was called from. */
export async function expectLayoutSettings(page: Page, values: Partial<Record<LayoutSetting, string>>): Promise<void> {
	const back = page.url();
	await page.goto("/settings/appearance");
	for (const [setting, value] of Object.entries(values) as [LayoutSetting, string][])
		await expectSelectValue(page.getByRole("combobox", { name: SETTINGS[setting], exact: true }), value);
	await page.goto(back);
}
