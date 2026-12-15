import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { DOMAIN, STORAGE_STATE } from "./support/constants";
import { apiContext, retireAccount, suppressMailboxTour, uniqueToken } from "./support/helpers";

// Admin in the glass design: its cards, dialogs, account menu and charts, on a desktop and a phone, in both themes,
// and nothing of it in the classic design. The admin's browser keeps its own layout (global-setup.ts), so the design
// is chosen for this browser only and no other spec sees it.

const PASSWORD = "glass-admin-password-123";
/** The account the first test adds through the page. */
const created: string[] = [];

test.afterAll(async () => {
	if (!created.length) return;
	const admin = await apiContext(STORAGE_STATE);
	const listed = await admin.get("/api/accounts");
	expect(listed.ok(), await listed.text()).toBe(true);
	const { accounts } = (await listed.json()) as { accounts: { id: string; email: string }[] };
	for (const username of created) {
		const account = accounts.find((item) => item.email === `${username}@${DOMAIN}`);
		if (account) await retireAccount(admin, account.id, username);
	}
	await admin.dispose();
});

async function openAdmin(
	browser: Browser,
	{ width = 1440, height = 900, phone = false, design = "glass", theme = "light" } = {},
): Promise<{ page: Page; errors: string[] }> {
	const context = await browser.newContext({
		storageState: STORAGE_STATE,
		viewport: { width, height },
		...(phone ? { isMobile: true, hasTouch: true } : {}),
	});
	await context.addInitScript(
		([chosen, colours]) => {
			localStorage.setItem("kite-inbox-design", chosen!);
			localStorage.setItem("kite-theme", colours!);
		},
		[design, theme],
	);
	const page = await context.newPage();
	await suppressMailboxTour(page);
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => {
		// A mailbox or a domain without a picture answers 404 for it, which the browser reports as an error.
		const { url } = message.location();
		if (message.type() === "error" && !url.includes("/avatar") && !url.includes("favicon")) errors.push(message.text());
	});
	return { page, errors };
}

const heading = (page: Page, name: string) => page.getByRole("heading", { name, level: 1 });

async function visit(page: Page, path: string, name: string) {
	await page.goto(path);
	// The first visit compiles the page on the dev server.
	await expect(heading(page, name)).toBeVisible({ timeout: 60_000 });
}

/** A computed style of the element. */
const style = (locator: Locator, property: string) =>
	locator.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);

/** The value a colour token of the design has where the element is, as the browser computes a colour. */
const token = (locator: Locator, name: string) =>
	locator.evaluate((element, variable) => {
		const probe = document.createElement("span");
		probe.style.backgroundColor = `var(${variable})`;
		element.appendChild(probe);
		const colour = getComputedStyle(probe).backgroundColor;
		probe.remove();
		return colour;
	}, name);

test("an account is added, opened and given its own glass menu", async ({ browser }) => {
	const { page, errors } = await openAdmin(browser);
	await visit(page, "/accounts", "Accounts");
	await expect(page.locator("html")).toHaveAttribute("data-design", "glass");
	await expect(page.locator('main [data-area="admin"]')).toHaveCount(1);

	const username = `glassadmin${uniqueToken("")}`.toLowerCase().replace(/[^a-z0-9]/g, "");
	created.push(username);
	await page.getByRole("button", { name: "New account" }).click();
	const dialog = page.getByRole("dialog", { name: "Add user account" });
	await expect(dialog).toHaveAttribute("data-area", "admin");
	await expect(dialog).toHaveCSS("border-radius", "18px");
	await dialog.getByPlaceholder("username").fill(username);
	await dialog.getByLabel("Password", { exact: true }).fill(PASSWORD);
	await dialog.getByRole("button", { name: "Create account" }).click();
	await expect(dialog).toHaveCount(0);

	await page.getByRole("link", { name: new RegExp(`${username}@${DOMAIN}`) }).click();
	await expect(heading(page, "Details")).toBeVisible({ timeout: 60_000 });
	// The account's cards are the design's, not white boxes.
	const card = page.locator("main section.ui-card").first();
	await expect(card).toHaveCSS("border-radius", "14px");
	expect(await style(card, "background-color")).toBe(await token(card, "--chip"));

	const menu = page.getByRole("navigation", { name: "Account settings" });
	const current = menu.getByRole("link", { name: "Details" });
	await expect(current).toHaveAttribute("aria-current", "page");
	await expect(current).toHaveCSS("font-weight", "700");
	await expect(current).toHaveCSS("border-radius", "10px");

	await menu.getByRole("link", { name: "Permissions" }).click();
	await expect(heading(page, "Permissions")).toBeVisible({ timeout: 60_000 });
	await expect(menu.getByRole("link", { name: "Permissions" })).toHaveAttribute("aria-current", "page");
	await page.getByRole("button", { name: "Save permissions" }).click();
	await expect(page.getByRole("button", { name: "Save permissions" })).toBeEnabled();
	expect(errors).toEqual([]);
	await page.context().close();
});

test("domains, routing, storage and webhooks keep their dialogs and details in glass", async ({ browser }) => {
	const api = await apiContext(STORAGE_STATE);
	const url = `https://hooks.example.com/${uniqueToken("glassadmin")}`;
	const created = await api.post("/api/webhooks", { data: { url, events: ["message.inbound"] } });
	expect(created.ok(), await created.text()).toBe(true);
	const { id: webhookId } = (await created.json()) as { id: string };
	try {
		const { page, errors } = await openAdmin(browser);
		await visit(page, "/domains", "Domains");
		await page.getByRole("button", { name: "Show details" }).first().click();
		await expect(page.getByRole("heading", { name: "Domain setup" })).toBeVisible({ timeout: 60_000 });
		await page.getByRole("button", { name: "New domain" }).click();
		const addDomain = page.getByRole("dialog", { name: "Add domain" });
		await expect(addDomain).toHaveAttribute("data-area", "admin");
		await expect(addDomain.getByLabel("Hostname")).toHaveCSS("border-radius", "10px");
		await page.keyboard.press("Escape");
		await expect(addDomain).toHaveCount(0);

		await visit(page, "/routing", "Routing");
		// The list of rules comes from the Settings component and is the design's fill too, not the classic one.
		const rules = page.locator("main .ui-card.divide-y");
		await expect(rules).toHaveCSS("border-radius", "14px");
		expect(await style(rules, "background-color")).toBe(await token(rules, "--chip"));
		// The rule dialog is portaled out of the page, so it carries the area itself.
		await page.getByRole("button", { name: "Add route" }).click();
		const addRule = page.getByRole("dialog", { name: "Add routing rule" });
		await expect(addRule).toHaveAttribute("data-area", "admin");
		await page.keyboard.press("Escape");
		await expect(addRule).toHaveCount(0);

		await visit(page, "/storage", "Storage");
		const stores = page.getByRole("region", { name: "Stores" });
		await expect(stores).toHaveCSS("border-radius", "14px");
		await stores.getByRole("button", { name: "Add store" }).click();
		await expect(page.getByRole("dialog")).toHaveAttribute("data-area", "admin");
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toHaveCount(0);

		await visit(page, "/webhooks", "Webhooks");
		const list = page.locator("main section.ui-card").filter({ hasText: url });
		await expect(list).toHaveCSS("border-radius", "14px");
		const endpoint = list.locator(":scope > div").filter({ hasText: url });
		await endpoint.getByRole("button", { name: "Delivery history" }).click();
		await expect(endpoint.getByRole("button", { name: "Hide delivery history" })).toBeVisible();
		expect(errors).toEqual([]);
		await page.context().close();
	} finally {
		await api.delete(`/api/webhooks/${webhookId}`);
		await api.dispose();
	}
});

for (const theme of ["light", "dark"])
	test(`AI usage draws its chart in the design's accent in the ${theme} theme`, async ({ browser }) => {
		const { page, errors } = await openAdmin(browser, { theme });
		await visit(page, "/ai-usage", "AI usage");
		const chart = page.getByRole("region", { name: "Usage by day" });
		await expect(chart).toHaveCSS("border-radius", "14px");
		// The legend's first mark is the bars' colour.
		const mark = chart.locator(".bg-blue-600").first();
		expect(await style(mark, "background-color")).toBe(await token(chart, "--indigo"));
		expect(errors).toEqual([]);
		await page.context().close();
	});

test("on a phone the pages fit and the account menu is a row of tabs", async ({ browser }) => {
	const { page, errors } = await openAdmin(browser, { width: 390, height: 844, phone: true });
	for (const [path, name] of [
		["/admin", "Overview"],
		["/domains", "Domains"],
		["/storage", "Storage"],
		["/general", "General"],
		["/backups", "Backups"],
	]) {
		await visit(page, path!, name!);
		expect(await page.evaluate(() => document.documentElement.scrollWidth), path).toBe(390);
	}
	await visit(page, "/domains", "Domains");
	await expect(page.locator(".admin-domains")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

	const { accounts } = (await (await page.request.get("/api/accounts")).json()) as { accounts: { id: string }[] };
	await visit(page, `/accounts/${accounts[0]!.id}`, "Details");
	const menu = page.getByRole("navigation", { name: "Account settings" });
	await expect(menu).toHaveCSS("flex-direction", "row");
	await expect(menu.getByRole("link", { name: "Details" })).toHaveCSS("font-weight", "700");
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the classic design has none of it", async ({ browser }) => {
	const { page, errors } = await openAdmin(browser, { design: "classic" });
	await visit(page, "/storage", "Storage");
	await expect(page.locator("html")).not.toHaveAttribute("data-design", /.*/);
	const stores = page.getByRole("region", { name: "Stores" });
	await expect(stores).toHaveCSS("border-radius", "12px");
	await expect(stores).toHaveCSS("background-color", "rgb(255, 255, 255)");

	const { accounts } = (await (await page.request.get("/api/accounts")).json()) as { accounts: { id: string }[] };
	await visit(page, `/accounts/${accounts[0]!.id}`, "Details");
	const current = page.getByRole("navigation", { name: "Account settings" }).getByRole("link", { name: "Details" });
	await expect(current).toHaveCSS("font-weight", "500");
	expect(errors).toEqual([]);
	await page.context().close();
});
