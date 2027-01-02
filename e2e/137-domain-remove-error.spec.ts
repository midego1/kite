import { expect, test } from "@playwright/test";
import { DOMAIN } from "./support/constants";

// Admin → Domains says why removing a domain did not work. The server's refusal is altered in the test, and so is the
// answer to the second try: no domain is removed.
const REASON = "The database is being restored, so nothing was deleted. Try again when that is done.";

test("a domain that cannot be removed says why, until a removal works", async ({ page }) => {
	let removals = 0;
	await page.route(/\/api\/domains\/[^/?]+$/, (route) => {
		if (route.request().method() !== "DELETE") return route.fallback();
		removals += 1;
		return removals === 1
			? route.fulfill({ status: 409, json: { error: REASON } })
			: route.fulfill({ json: { success: true } });
	});
	await page.goto("/domains");
	const actions = page.getByRole("button", { name: `Actions for ${DOMAIN}` });
	const reason = page.getByRole("alert").filter({ hasText: REASON });
	const remove = async () => {
		await actions.click();
		await page.getByRole("menuitem", { name: "Remove domain" }).click();
		const dialog = page.getByRole("alertdialog");
		await dialog.getByRole("textbox").fill(DOMAIN);
		await dialog.getByRole("button", { name: "Remove domain" }).click();
	};
	await remove();
	await expect(reason).toBeVisible();
	await remove();
	await expect.poll(() => removals).toBe(2);
	await expect(reason).toHaveCount(0);
});
