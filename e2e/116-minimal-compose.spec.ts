import { expect, test, type APIRequestContext, type Browser, type Locator, type Page } from "@playwright/test";
import { createSignedInAccount } from "./support/auto-read";
import { chooseWindowOption, openFormatting } from "./support/composer";
import { STORAGE_STATE } from "./support/constants";
import { apiContext, setSendingSettings, suppressMailboxTour, uniqueToken } from "./support/helpers";

// The composer's few visible actions: Send and its menu, Attach, Aa (the formatting row, remembered per browser),
// Write with Kite while AI is on and Delete draft; Minimize and Close in the header, the other window choices in ⋯.

let user: Awaited<ReturnType<typeof createSignedInAccount>>;
let storageState: Awaited<ReturnType<APIRequestContext["storageState"]>>;

test.beforeAll(async () => {
	test.setTimeout(300_000);
	const admin = await apiContext(STORAGE_STATE);
	user = await createSignedInAccount(admin, `mc${uniqueToken("mc").slice(-8)}`);
	await admin.dispose();
	await setSendingSettings(user.api, { previewEnabled: false, undoSeconds: 0 });
	storageState = await user.api.storageState();
});

test.afterAll(async () => {
	await user?.api.dispose();
});

async function openPage(
	browser: Browser,
	{ design = "classic", width = 1440, height = 900, phone = false, ai = true } = {},
): Promise<{ page: Page; errors: string[] }> {
	// The account's choice wins over the browser's, so both are set.
	const saved = await user.api.patch("/api/settings/layout", { data: { layout: { inboxDesign: design } } });
	expect(saved.ok(), await saved.text()).toBe(true);
	const context = await browser.newContext({
		storageState,
		viewport: { width, height },
		...(phone ? { isMobile: true, hasTouch: true } : {}),
	});
	await context.addInitScript((value) => localStorage.setItem("kite-inbox-design", value), design);
	const page = await context.newPage();
	await suppressMailboxTour(page);
	await page.route("**/api/agent/compose?*", (route) =>
		route.fulfill({ json: ai ? { available: true } : { available: false, reason: "mailbox_ai_off" } }),
	);
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	return { page, errors };
}

const composer = (page: Page) => page.locator('[data-compose-sheet="popup"]');
const body = (page: Page) => composer(page).getByRole("textbox", { name: "Message body" });
const formatting = (page: Page) => composer(page).getByRole("group", { name: "Formatting" });
const aa = (page: Page) => composer(page).getByRole("button", { name: "Formatting", exact: true });

async function openComposer(page: Page): Promise<Locator> {
	await page
		.getByRole("button", { name: /^(Compose new email|Compose)$/ })
		.first()
		.click();
	await expect(body(page)).toBeEditable({ timeout: 60_000 });
	return composer(page);
}

/** The names of the buttons on screen in a part of the composer, in order. */
async function buttonNames(part: Locator): Promise<string[]> {
	return part
		.locator("button:visible")
		.evaluateAll((buttons) =>
			buttons.map((button) => button.getAttribute("aria-label") ?? button.textContent?.trim() ?? ""),
		);
}

for (const design of ["classic", "glass"] as const) {
	test(`${design}: few actions show, and the formatting row opens with Aa and is remembered`, async ({ browser }) => {
		const { page, errors } = await openPage(browser, { design });
		await page.goto("/inbox");
		const sheet = await openComposer(page);
		await expect(sheet.getByRole("button", { name: "Write with Kite" })).toBeVisible();
		expect(await buttonNames(sheet.locator("[data-compose-toolbar]"))).toEqual([
			"Send",
			"Schedule send options",
			"Attach files",
			"Formatting",
			"Write with Kite",
			"Delete draft",
		]);
		expect(await buttonNames(sheet.locator("[data-compose-header]"))).toEqual([
			"Minimize composer",
			"Window options",
			"Close composer",
		]);
		await expect(aa(page)).toHaveAttribute("aria-expanded", "false");
		await expect(formatting(page)).toBeHidden();

		await openFormatting(sheet);
		await expect(aa(page)).toHaveAttribute("aria-expanded", "true");
		for (const name of [
			"Bold (⌘B)",
			"Italic (⌘I)",
			"Underline (⌘U)",
			"Strikethrough",
			"Bulleted list",
			"Numbered list",
			"Quote",
			"Insert link",
			"Clear formatting",
		])
			await expect(formatting(page).getByRole("button", { name, exact: true })).toBeVisible();
		await expect(formatting(page).getByRole("button", { name: /^Paragraph direction/ })).toBeVisible();

		// The editor keeps the caret when the row is used.
		await body(page).click();
		await page.keyboard.type("Hello ");
		await formatting(page).getByRole("button", { name: "Bold (⌘B)" }).click();
		await page.keyboard.type("there");
		await expect(body(page).locator("b, strong")).toHaveText("there");

		await page.reload();
		await openComposer(page);
		await expect(formatting(page)).toBeVisible();
		await aa(page).click();
		await expect(formatting(page)).toBeHidden();
		expect(errors).toEqual([]);
		await page.context().close();
	});
}

test("glass: Write with Kite keeps its colour while its panel is open", async ({ browser }) => {
	const { page, errors } = await openPage(browser, { design: "glass" });
	// No colour transition, so the first reading after the click is the final one.
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.goto("/inbox");
	const kite = (await openComposer(page)).getByRole("button", { name: "Write with Kite" });
	await expect(kite).toBeVisible();
	const indigo = await kite.evaluate((button) => getComputedStyle(button).color);
	await kite.click();
	await expect(kite).toHaveAttribute("aria-expanded", "true");
	await expect(kite).toHaveCSS("color", indigo);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the editor's key shortcuts work with the formatting row closed", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await page.goto("/inbox");
	// The command palette loads on first use: open it once, so that Ctrl+K in the editor would show it at once.
	const palette = page.getByRole("combobox", { name: "Search commands" });
	await expect(async () => {
		if (!(await palette.isVisible())) await page.keyboard.press("Control+k");
		await expect(palette).toBeVisible({ timeout: 5_000 });
	}).toPass({ timeout: 60_000 });
	await page.keyboard.press("Escape");
	await expect(palette).toHaveCount(0);
	await openComposer(page);
	await expect(formatting(page)).toBeHidden();
	await aa(page).hover();
	await expect(page.getByRole("tooltip")).toHaveText(
		"Formatting (bold Ctrl+B, italic Ctrl+I, underline Ctrl+U, link Ctrl+K)",
	);
	await body(page).click();
	for (const [key, word] of [
		["b", "bold"],
		["i", "italic"],
		["u", "under"],
	]) {
		await page.keyboard.press(`Control+${key}`);
		await page.keyboard.type(word);
		await page.keyboard.press(`Control+${key}`);
		await page.keyboard.type(" ");
	}
	await expect(body(page).locator("b, strong")).toHaveText("bold");
	await expect(body(page).locator("i, em")).toHaveText("italic");
	await expect(body(page).locator("u")).toHaveText("under");

	await page.keyboard.press("Control+k");
	const address = page.getByLabel("Link address");
	await expect(address).toBeFocused();
	await expect(palette).toHaveCount(0);
	await address.fill("example.com/keys");
	await address.press("Enter");
	await expect(body(page).locator('a[href="https://example.com/keys"]')).toHaveCount(1);
	await expect(palette).toHaveCount(0);
	await expect(formatting(page)).toBeHidden();
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the ⋯ menu opens and restores the modal composer, and Escape closes only the menu", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await page.goto("/inbox");
	const sheet = await openComposer(page);
	await chooseWindowOption(sheet, "Open composer as modal");
	const dialog = page.getByRole("dialog", { name: "Compose message" });
	await expect(dialog).toBeVisible();

	await dialog.getByRole("button", { name: "Window options" }).click();
	await expect(page.getByRole("menuitem", { name: "Restore floating composer" })).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByRole("menu")).toHaveCount(0);
	await expect(dialog).toBeVisible();

	await chooseWindowOption(dialog, "Restore floating composer");
	await expect(dialog).toHaveCount(0);
	await expect(sheet).toBeVisible();
	expect(errors).toEqual([]);
	await page.context().close();
});

test("Write with Kite is left out while AI is off for the mailbox", async ({ browser }) => {
	const { page } = await openPage(browser, { ai: false });
	await page.goto("/inbox");
	const answered = page.waitForResponse((response) => response.url().includes("/api/agent/compose?"));
	const sheet = await openComposer(page);
	await answered;
	await expect(sheet.getByRole("button", { name: "Delete draft" })).toBeVisible();
	await expect(sheet.getByRole("button", { name: /^Write with Kite/ })).toHaveCount(0);
	await page.context().close();
});

test("a very short window keeps Send and Aa on screen with the formatting row open", async ({ browser }) => {
	const { page } = await openPage(browser, { design: "glass", width: 1100, height: 240 });
	await page.goto("/inbox");
	const sheet = await openComposer(page);
	await openFormatting(sheet);
	await expect(formatting(page)).toBeVisible();
	for (const target of [sheet.getByRole("button", { name: "Send", exact: true }), aa(page)])
		await expect(target).toBeInViewport({ ratio: 1 });
	await page.context().close();
});

for (const design of ["classic", "glass"] as const) {
	for (const direction of ["ltr", "rtl"] as const) {
		test(`${design} ${direction} phone: the toolbar is one row and the formatting row stays on screen`, async ({
			browser,
		}) => {
			const { page } = await openPage(browser, { design, width: 390, height: 844, phone: true });
			await page.context().addInitScript((value) => localStorage.setItem("kite-interface-direction", value), direction);
			await user.api.patch("/api/settings/layout", { data: { layout: { interfaceDirection: direction } } });
			try {
				await page.goto("/inbox");
				await expect(page.locator("html")).toHaveAttribute("dir", direction);
				const sheet = await openComposer(page);
				await expect(sheet.getByRole("button", { name: "Write with Kite" })).toBeVisible();
				const centres = await sheet
					.locator("[data-compose-toolbar] button:visible")
					.evaluateAll((buttons) =>
						buttons.map((button) => Math.round(button.getBoundingClientRect().y + button.clientHeight / 2)),
					);
				expect(Math.max(...centres) - Math.min(...centres)).toBeLessThanOrEqual(4);
				await openFormatting(sheet);
				for (const button of await formatting(page).getByRole("button").all()) {
					const box = (await button.boundingBox())!;
					expect(box.x).toBeGreaterThanOrEqual(0);
					expect(box.x + box.width).toBeLessThanOrEqual(390);
				}
				await expect(sheet.getByRole("button", { name: "Send", exact: true })).toBeInViewport();
			} finally {
				await user.api.patch("/api/settings/layout", { data: { layout: { interfaceDirection: "auto" } } });
				await page.context().close();
			}
		});
	}
}
