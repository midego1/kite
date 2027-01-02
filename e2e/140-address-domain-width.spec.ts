import { expect, test, type Locator, type Page } from "@playwright/test";
import {
	addInventedDomains,
	LONG_DOMAIN,
	openAccountForm,
	openAliasForm,
	openMailboxForm,
	ORDINARY_DOMAIN,
} from "./support/address-forms";
import { DOMAIN } from "./support/constants";

// The domain beside the @ in New mailbox, New account with its aliases and the alias form of a mailbox: readable while
// there is room for it, cut off only when there is not, and then whole in the open list.

/** Every address field: its form, the name's label and the domain's. */
const FIELDS = [
	{ form: openMailboxForm, name: "Email address", domain: "Domain" },
	{ form: openAccountForm, name: "Email", domain: "Domain" },
	{ form: openAccountForm, name: "Alias 1 username", domain: "Alias 1 domain" },
	{ form: openAliasForm, name: "New alias", domain: "New alias domain" },
];

async function openField(page: Page, field: (typeof FIELDS)[number], chosen: string) {
	const form = await field.form(page, chosen);
	// The list that closed last gives the focus back a moment later.
	await expect(form.getByRole("combobox").last()).toBeFocused();
	const name = form.getByLabel(field.name, { exact: true });
	return { name, box: name.locator(".."), domain: form.getByRole("combobox", { name: field.domain, exact: true }) };
}

const widthOf = async (part: Locator) => (await part.boundingBox())!.width;

/** Whether the chosen domain is drawn without being cut off. */
const isWhole = (domain: Locator) =>
	domain.locator(".truncate").evaluate((node) => node.scrollWidth <= node.clientWidth && node.clientWidth > 0);

for (const width of [390, 720, 850, 1280]) {
	test(`the chosen domain is readable at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		// On a phone an alias row has room for a short domain only.
		const domain = width < 720 ? DOMAIN : ORDINARY_DOMAIN;
		await addInventedDomains(page, [ORDINARY_DOMAIN]);
		for (const field of FIELDS) {
			const shown = await openField(page, field, domain);
			// Beside two menus the card of a mailbox is narrower at 850px than on a phone: no domain fits there.
			const fits = !(width === 850 && field.form === openAliasForm);
			expect(await isWhole(shown.domain), field.name).toBe(fits);
			expect(await widthOf(shown.name), field.name).toBeGreaterThanOrEqual(90);
		}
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

test("one very long domain in the list leaves the name its room on a desktop", async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await addInventedDomains(page, [LONG_DOMAIN]);
	for (const field of FIELDS) {
		const { name, box, domain } = await openField(page, field, DOMAIN);
		expect(await isWhole(domain), field.name).toBe(true);
		expect((await widthOf(name)) / (await widthOf(box)), field.name).toBeGreaterThan(0.33);
	}
});

test("the box shows the keyboard focus of the name and of the domain", async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	for (const field of FIELDS) {
		const { name, box, domain } = await openField(page, field, DOMAIN);
		const border = () => box.evaluate((node) => getComputedStyle(node).borderTopColor);
		await page.evaluate(() => (document.activeElement as HTMLElement).blur());
		const quiet = await border();
		await name.focus();
		const focused = await border();
		expect(focused, field.name).not.toBe(quiet);
		await page.keyboard.press("Tab");
		await expect(domain).toBeFocused();
		expect(await border(), field.domain).toBe(focused);
	}
});
