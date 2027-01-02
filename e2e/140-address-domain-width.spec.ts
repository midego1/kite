import { expect, test, type Locator } from "@playwright/test";
import {
	addInventedDomains,
	LONG_DOMAIN,
	openAccountForm,
	openMailboxForm,
	ORDINARY_DOMAIN,
} from "./support/address-forms";
import { DOMAIN } from "./support/constants";

// The domain beside the @ in New mailbox, New account and its aliases: readable while there is room for it, cut off
// only when there is not, and then whole in the open list.

/** Whether the chosen domain is drawn without being cut off. */
const isWhole = (domain: Locator) =>
	domain.locator(".truncate").evaluate((node) => node.scrollWidth <= node.clientWidth && node.clientWidth > 0);

for (const width of [390, 720, 850, 1280]) {
	test(`the chosen domain is readable at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		// On a phone an alias row has room for a short domain only.
		const domain = width < 720 ? DOMAIN : ORDINARY_DOMAIN;
		await addInventedDomains(page, [ORDINARY_DOMAIN]);
		const mailbox = await openMailboxForm(page, domain);
		expect(await isWhole(mailbox.getByRole("combobox", { name: "Domain" }))).toBe(true);
		const account = await openAccountForm(page, domain);
		expect(await isWhole(account.getByRole("combobox", { name: "Domain", exact: true }))).toBe(true);
		expect(await isWhole(account.getByRole("combobox", { name: "Alias 1 domain" }))).toBe(true);
	});
}

test("a domain too long for the field leaves room for the name and is whole in the open list", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await addInventedDomains(page, [LONG_DOMAIN]);
	const dialog = await openMailboxForm(page, LONG_DOMAIN);
	const domain = dialog.getByRole("combobox", { name: "Domain" });
	expect(await isWhole(domain)).toBe(false);
	expect((await dialog.getByLabel("Email address").boundingBox())!.width).toBeGreaterThanOrEqual(90);
	await domain.click();
	const option = page.getByRole("option", { name: LONG_DOMAIN });
	await expect(option).toBeVisible();
	const text = await option.evaluate((node) => {
		const range = document.createRange();
		range.selectNodeContents(node);
		const { left, right } = range.getBoundingClientRect();
		const list = node.closest("[role=listbox]")!.getBoundingClientRect();
		return { inList: left >= list.left && right <= list.right, onScreen: list.left >= 0 && list.right <= innerWidth };
	});
	expect(text).toEqual({ inList: true, onScreen: true });
});
