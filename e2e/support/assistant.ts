import { expect, type Locator, type Page } from "@playwright/test";

// By role: a closed docked panel stays in the page, inert and hidden from assistive technology, which a CSS locator
// would still call visible.
const assistantPanel = (page: Page) => page.getByRole("region", { name: "Email assistant", exact: true });

/**
 * Opens the email assistant with its key (`.`) and returns the panel; a panel that is already open stays open.
 * The sidebar has no button for it while keyboard shortcuts are on.
 */
export async function openAssistant(page: Page): Promise<Locator> {
	const panel = assistantPanel(page);
	// The key is bound once the shortcut preference and the assistant's availability have loaded.
	await expect(async () => {
		if (!(await panel.isVisible())) await page.keyboard.press(".");
		await expect(panel).toBeVisible({ timeout: 5_000 });
	}).toPass({ timeout: 90_000 });
	return panel;
}

export async function closeAssistant(page: Page): Promise<void> {
	await page.getByRole("button", { name: "Close assistant", exact: true }).click();
	await expect(assistantPanel(page)).toBeHidden();
}
