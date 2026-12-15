import { expect, test, type APIRequestContext, type Browser, type Locator, type Page } from "@playwright/test";
import { createSignedInAccount } from "./support/auto-read";
import { STORAGE_STATE } from "./support/constants";
import { expectNightText } from "./support/contrast";
import { apiContext, confirmIdentity, retireAccount, suppressMailboxTour, uniqueToken } from "./support/helpers";
import { chooseOption } from "./support/select";

// Settings and Import in the glass design: every page in the glass frame and inside the area's root, a mailbox rule
// made and removed through its dialog, switches and checkboxes in the working accent, the connected-account and import
// forms, and none of it in the classic design.

test.describe.configure({ mode: "serial" });

let user: Awaited<ReturnType<typeof createSignedInAccount>>;
let username: string;
let storageState: Awaited<ReturnType<APIRequestContext["storageState"]>>;

test.beforeAll(async () => {
	test.setTimeout(300_000);
	const admin = await apiContext(STORAGE_STATE);
	username = `gt${uniqueToken("s").slice(-8)}`;
	user = await createSignedInAccount(admin, username);
	await admin.dispose();
	storageState = await user.api.storageState();
});

test.afterAll(async () => {
	if (!user) return;
	await user.api.dispose();
	const admin = await apiContext(STORAGE_STATE);
	await retireAccount(admin, user.id, username);
	await admin.dispose();
});

async function openPage(
	browser: Browser,
	{ width = 1440, height = 900, phone = false, design = "glass" as "glass" | "classic" } = {},
): Promise<{ page: Page; errors: string[] }> {
	const context = await browser.newContext({
		storageState,
		viewport: { width, height },
		...(phone ? { isMobile: true, hasTouch: true } : {}),
	});
	// The account's choice wins over the browser's, so both are set.
	const saved = await user.api.patch("/api/settings/layout", { data: { layout: { inboxDesign: design } } });
	expect(saved.ok(), await saved.text()).toBe(true);
	await context.addInitScript((value) => localStorage.setItem("kite-inbox-design", value), design);
	const page = await context.newPage();
	await suppressMailboxTour(page);
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => {
		// A mailbox without a picture answers 404 for it, which the browser reports as an error.
		if (message.type() === "error" && !message.location().url.includes("/avatar")) errors.push(message.text());
	});
	return { page, errors };
}

const area = (page: Page) => page.locator('[data-page-panels][data-area="settings"]');
const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name });

const style = (locator: Locator, property: string) =>
	locator.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);

/** What a token comes to as a background on this element, in the form computed styles are reported in. */
const token = (locator: Locator, name: string) =>
	locator.evaluate((element, variable) => {
		const probe = document.createElement("span");
		probe.style.backgroundColor = `var(${variable})`;
		(element.parentElement ?? element).appendChild(probe);
		const value = getComputedStyle(probe).backgroundColor;
		probe.remove();
		return value;
	}, name);

const PAGES = [
	["/settings/account", "My account"],
	["/settings/appearance", "Appearance"],
	["/settings/security", "Security"],
	["/settings/inbox", "Inbox settings"],
	["/settings/composing", "Composing"],
	["/settings/notifications", "Notifications"],
	["/settings/rules", "Rules & routing"],
	["/settings/bounced-addresses", "Bounced addresses"],
	["/settings/connected-accounts", "Connected accounts"],
	["/settings/app-passwords", "App passwords"],
	["/settings/api-keys", "API keys"],
	["/settings/mcp-apps", "MCP apps"],
	["/settings/apps", "Apps and devices"],
	["/settings/import", "Import"],
	["/settings/export", "Export"],
	["/settings/about", "Help & about"],
] as const;

for (const phone of [false, true]) {
	test(`every Settings page is in glass ${phone ? "on a phone" : "on a desktop"}, no wider than the window`, async ({
		browser,
	}) => {
		test.setTimeout(240_000);
		const { page, errors } = await openPage(browser, phone ? { width: 390, height: 844, phone } : {});
		for (const [path, name] of PAGES) {
			await page.goto(path);
			await expect(heading(page, name)).toBeVisible({ timeout: 60_000 });
			await expect(page.locator("html")).toHaveAttribute("data-design", "glass");
			await expect(area(page)).toHaveCount(1);
			const overflow = await page.evaluate(
				() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
			);
			expect(overflow, path).toBeLessThanOrEqual(0);
		}
		expect(errors).toEqual([]);
		await page.context().close();
	});
}

test("a mailbox rule is made and removed through its glass dialog", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await page.goto("/settings/rules");
	await page.getByRole("button", { name: "New rule" }).click({ timeout: 60_000 });
	const dialog = page.getByRole("dialog", { name: "New rule" });
	await expect(dialog).toHaveAttribute("data-area", "settings");
	await dialog.getByLabel("Value").fill("offers@outside.test");
	await chooseOption(dialog.getByLabel("Destination"), "Spam");
	await dialog.getByRole("button", { name: "Create rule" }).click();
	await expect(dialog).toBeHidden();

	const row = page.getByRole("button", { name: /offers@outside\.test/ });
	await expect(row).toBeVisible();
	// The row lies on its card without the classic grey fill, and the keyboard's mark is an outline.
	await page.mouse.move(0, 0);
	await expect.poll(() => style(row, "background-color")).toBe("rgba(0, 0, 0, 0)");
	await row.focus();
	await page.keyboard.press("Shift+Tab");
	await page.keyboard.press("Tab");
	await expect(row).toBeFocused();
	expect(await style(row, "outline-style")).toBe("solid");

	await row.getByRole("button", { name: "Delete rule" }).click();
	await page.getByRole("button", { name: "Delete rule" }).last().click();
	await expect(row).toBeHidden();
	expect(errors).toEqual([]);
	await page.context().close();
});

test("a switch and a checkbox are drawn in the working accent when on", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await page.goto("/settings/inbox");
	const toggle = page.getByRole("switch", { name: "Group emails into conversations" });
	await expect(toggle).toBeVisible({ timeout: 60_000 });
	const wasOn = (await toggle.getAttribute("aria-checked")) === "true";
	if (!wasOn) await toggle.click();
	await expect.poll(async () => style(toggle, "background-color")).toBe(await token(toggle, "--indigo"));
	await toggle.click();
	await expect.poll(async () => style(toggle, "background-color")).toBe(await token(toggle, "--hair-strong"));
	// Off, its edge is an inset shadow, so the only outline a switch ever has is the keyboard's mark.
	await expect(toggle).toHaveCSS("outline-style", "none");
	await page.keyboard.press("Tab");
	await page.keyboard.press("Shift+Tab");
	await expect(toggle).toBeFocused();
	await expect(toggle).toHaveCSS("outline-style", "solid");
	await expect(toggle).toHaveCSS("outline-width", "2px");
	if (wasOn) await toggle.click();

	await page.goto("/settings/import");
	const box = page.getByRole("checkbox", { name: "Inbox" });
	await expect(box).toBeChecked({ timeout: 60_000 });
	await expect.poll(async () => style(box, "background-color")).toBe(await token(box, "--indigo"));
	// The import route has a layout of its own, which brings the area's stylesheet too.
	await expect(page.locator(".settings-file")).toHaveCSS("border-top-left-radius", "10px");
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the connect dialog and the forwarding guide are drawn in glass", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await page.goto("/settings/connected-accounts");
	const providers = page.locator(".ui-chip[aria-pressed]");
	await expect(providers.first()).toBeVisible({ timeout: 60_000 });
	const other = providers.filter({ hasText: "Fastmail" });
	await other.click();
	await expect(other).toHaveAttribute("aria-pressed", "true");
	await expect.poll(() => style(other, "box-shadow")).toContain("inset");

	await page.getByRole("button", { name: "Connect account" }).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toHaveAttribute("data-area", "settings");
	await expect(dialog.getByLabel("Email address")).toHaveCSS("border-top-left-radius", "10px");
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	expect(errors).toEqual([]);
	await page.context().close();
});

test("at night Settings is written in light ink on the design's own fills", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await page.context().addInitScript(() => localStorage.setItem("kite-theme", "dark"));
	await page.goto("/settings/import");
	await expect(heading(page, "Import")).toBeVisible({ timeout: 60_000 });
	await expect(page.locator("html")).toHaveAttribute("data-design", "glass");
	await expectNightText(heading(page, "Import"));
	const card = area(page).locator(".ui-card").first();
	await expect.poll(async () => style(card, "background-color")).toBe(await token(card, "--chip"));
	expect(await area(page).evaluate((element) => getComputedStyle(element).getPropertyValue("--settings-ok"))).toBe(
		"#9ad8ae",
	);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the instructions for an MCP key are an inset in the key's dialog, not a card in a card", async ({ browser }) => {
	// Creating a key needs the proof of identity the page would otherwise ask for.
	await confirmIdentity(user.api);
	storageState = await user.api.storageState();
	const { page, errors } = await openPage(browser);
	await page.goto("/settings/api-keys");
	await expect(heading(page, "API keys")).toBeVisible({ timeout: 60_000 });
	await page.getByRole("button", { name: "New API key" }).click();
	const dialog = page.getByRole("dialog", { name: "Create API key" });
	await dialog.getByLabel("Key name").fill(`Glass ${uniqueToken("k")}`);
	await dialog.getByRole("checkbox", { name: /Allow MCP access/ }).check();
	await dialog.getByRole("checkbox", { name: /Read mail/ }).check();
	await dialog.getByRole("checkbox", { name: new RegExp(`${username}@`) }).check();
	await dialog.getByRole("button", { name: "Create API key" }).click();
	const created = page.getByRole("dialog", { name: "API key created" });
	await expect(created).toBeVisible({ timeout: 30_000 });
	await expect(created.getByRole("button", { name: "Copy prompt" })).toBeVisible();
	const instructions = created.locator("pre");
	await expect(instructions).not.toHaveClass(/ui-card/);
	await expect(instructions).toHaveClass(/ui-code/);
	await expect.poll(() => style(instructions, "background-color")).toBe(await token(instructions, "--wash"));
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the classic design draws none of it", async ({ browser }) => {
	const { page, errors } = await openPage(browser, { design: "classic" });
	await page.goto("/settings/import");
	await expect(heading(page, "Import")).toBeVisible({ timeout: 60_000 });
	await expect(page.locator("html")).not.toHaveAttribute("data-design", /.*/);
	await expect(page.locator(".settings-file")).not.toHaveCSS("border-top-left-radius", "10px");
	const box = page.getByRole("checkbox", { name: "Inbox" });
	await expect(box).toBeChecked();
	// No glass token exists, so nothing can have been drawn with one.
	expect(await area(page).evaluate((element) => getComputedStyle(element).getPropertyValue("--settings-ok"))).toBe("");
	expect(errors).toEqual([]);
	await page.context().close();
});
