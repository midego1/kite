import { expect, type Locator, type Page } from "@playwright/test";
import { DOMAIN, SUPPORT_ADDRESS } from "./constants";
import { chooseOption } from "./select";

/** An invented domain of ordinary length, and one no form has room for. */
export const ORDINARY_DOMAIN = "adventure-works.example";
export const LONG_DOMAIN = "newsletters.customer-service.northwind-traders-international.example";

/** Adds invented domains to the lists the address forms read, in this page only; nothing is created. */
export async function addInventedDomains(page: Page, hostnames: string[]): Promise<void> {
	await page.route("**/api/domains", async (route) => {
		if (route.request().method() !== "GET") return route.fallback();
		const response = await route.fetch();
		const body = (await response.json()) as { domains: { id: string; hostname: string }[] };
		const [first] = body.domains.filter((domain) => domain.hostname === DOMAIN);
		const added = hostnames.map((hostname, index) => ({ ...first, id: `invented-${index}`, hostname }));
		await route.fulfill({ response, json: { ...body, domains: [...body.domains, ...added] } });
	});
	await page.route("**/api/mailboxes/*/aliases", async (route) => {
		if (route.request().method() !== "GET") return route.fallback();
		const response = await route.fetch();
		const body = (await response.json()) as { availableDomains: { id: string; hostname: string }[] };
		const added = hostnames.map((hostname, index) => ({ id: `invented-${index}`, hostname }));
		await route.fulfill({ response, json: { ...body, availableDomains: [...body.availableDomains, ...added] } });
	});
}

/** Admin → Mailboxes → New mailbox with a name and `domain` filled in. */
export async function openMailboxForm(page: Page, domain: string): Promise<Locator> {
	await page.goto("/mailboxes");
	await page.getByRole("button", { name: "New mailbox" }).click();
	const dialog = page.getByRole("dialog", { name: "Create mailbox" });
	await dialog.getByLabel("Name").fill("Support");
	await dialog.getByLabel("Email address").fill("help");
	await chooseOption(dialog.getByRole("combobox", { name: "Domain" }), { label: domain });
	return dialog;
}

/** Admin → Accounts → New account with one alias, both on `domain`. */
export async function openAccountForm(page: Page, domain: string): Promise<Locator> {
	await page.goto("/accounts");
	await page.getByRole("button", { name: "New account" }).click();
	const dialog = page.getByRole("dialog", { name: "Add user account" });
	await dialog.getByLabel("Email").fill("sam");
	await chooseOption(dialog.getByRole("combobox", { name: "Domain", exact: true }), { label: domain });
	await dialog.getByRole("button", { name: /alias/i }).click();
	await dialog.getByLabel("Alias 1 username").fill("sales");
	await chooseOption(dialog.getByRole("combobox", { name: "Alias 1 domain" }), { label: domain });
	await expect(dialog.getByRole("combobox", { name: "Alias 1 domain" })).toContainText(domain);
	return dialog;
}

/** Admin → Mailboxes → a mailbox, with a new alias on `domain` filled in; returns its Aliases card. */
export async function openAliasForm(page: Page, domain: string): Promise<Locator> {
	const response = await page.request.get("/api/mailboxes");
	const { mailboxes } = (await response.json()) as { mailboxes: { id: string; address: string }[] };
	await page.goto(`/mailboxes/${mailboxes.find((mailbox) => mailbox.address === SUPPORT_ADDRESS)!.id}`);
	const card = page.locator(".ui-card").filter({ has: page.getByLabel("New alias", { exact: true }) });
	await card.getByLabel("New alias", { exact: true }).fill("sales");
	await chooseOption(card.getByRole("combobox", { name: "New alias domain" }), { label: domain });
	return card;
}
