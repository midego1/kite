import { expect, type Locator, type Page } from "@playwright/test";
import { waitForStartupScreen } from "./helpers";

// By role: a closed docked panel stays in the page, inert and hidden from assistive technology, which a CSS locator
// would still call visible.
const assistantPanel = (page: Page) => page.getByRole("region", { name: "Email assistant", exact: true });

/**
 * Opens the email assistant with its key (`.`) and returns the panel; a panel that is already open stays open.
 * The sidebar has no button for it while keyboard shortcuts are on.
 */
export async function openAssistant(page: Page): Promise<Locator> {
	const panel = assistantPanel(page);
	// The key already works under the startup screen. A panel that opens there, while the page is still being laid out,
	// can raise "ResizeObserver loop completed with undelivered notifications", and the dev server's error overlay then
	// covers the page for the rest of the test. Once the page is up this returns at once: the faded screen stays in it.
	await waitForStartupScreen(page);
	// The key opens nothing until the assistant's availability has loaded, so it is pressed again.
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
