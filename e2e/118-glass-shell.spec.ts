import { expect, test, type APIRequestContext, type Browser, type Locator, type Page } from "@playwright/test";
import { createSignedInAccount } from "./support/auto-read";
import { STORAGE_STATE, VERSION_ROUTE } from "./support/constants";
import { expectReadableStates } from "./support/button-contrast";
import {
	apiContext,
	deliverInbound,
	setSendingSettings,
	suppressMailboxTour,
	uniqueToken,
	waitForStartupScreen,
} from "./support/helpers";
import { turnScreenerOff } from "./support/screener";

// The glass design's shared shell: one frame for every signed-in page, with the Settings panels and their menu, the
// shared controls, a menu, a dialog, a toast and the command palette in glass, the narrow and phone frames, and nothing
// of it in the classic design.

test.describe.configure({ mode: "serial" });

let user: Awaited<ReturnType<typeof createSignedInAccount>>;
let storageState: Awaited<ReturnType<APIRequestContext["storageState"]>>;
let subject: string;

test.beforeAll(async () => {
	test.setTimeout(300_000);
	const token = uniqueToken("glassshell");
	subject = `${token} newsletter`;
	const admin = await apiContext(STORAGE_STATE);
	user = await createSignedInAccount(admin, `gs${token.slice(-8)}`);
	await admin.dispose();
	await turnScreenerOff(user.api, user.mailboxId);
	const { mailboxes } = (await (await user.api.get("/api/mailboxes")).json()) as {
		mailboxes: { id: string; localPart: string; hostname: string }[];
	};
	const mailbox = mailboxes.find((item) => item.id === user.mailboxId)!;
	await deliverInbound(user.api, {
		from: `"Outside Sender" <sender@outside.test>`,
		to: `${mailbox.localPart}@${mailbox.hostname}`,
		subject,
	});
	storageState = await user.api.storageState();
});

test.afterAll(async () => {
	await user?.api.dispose();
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

const html = (page: Page) => page.locator("html");
const panels = (page: Page) => page.locator("[data-page-panels] > .section-panel");
const settingsMenu = (page: Page) => page.getByRole("complementary", { name: "Settings menu" });

/** A computed style of the element, or of its pseudo-element. */
const style = (locator: Locator, property: string, pseudo?: string) =>
	locator.evaluate(
		(element, [name, part]) => getComputedStyle(element, part || null).getPropertyValue(name!),
		[property, pseudo ?? ""],
	);

async function openSettings(page: Page) {
	await page.goto("/settings/appearance");
	await expect(page.getByRole("switch", { name: "New inbox design (preview)" })).toBeVisible({ timeout: 60_000 });
}

test("Settings is in the same glass frame, with its menu and page as sheets", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await openSettings(page);
	await expect(html(page)).toHaveAttribute("data-design", "glass");
	await expect(html(page)).not.toHaveAttribute("data-inbox", /.*/);
	await expect(page.locator(".glass-sky")).toHaveCount(1);
	await expect(page.locator('[data-glass-sheet="far"]')).toHaveCount(1);
	await expect(panels(page)).toHaveCount(2);
	for (const index of [0, 1])
		expect(await style(panels(page).nth(index), "backdrop-filter", "::before")).toContain("blur");

	// The page on screen is the bright pill of the menu.
	const current = settingsMenu(page).getByRole("link", { name: "Appearance", exact: true });
	await expect(current).toHaveAttribute("aria-current", "page");
	await expect(current).toHaveCSS("font-weight", "700");
	await expect(current).not.toHaveCSS("box-shadow", "none");

	await settingsMenu(page).getByRole("link", { name: "My account", exact: true }).click();
	await expect(page).toHaveURL(/\/settings\/account$/);
	await expect(html(page)).toHaveAttribute("data-design", "glass");
	await expect(panels(page)).toHaveCount(2);
	// The shared controls: a field and the primary action, which is the one gradient.
	await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveCSS("border-radius", "10px");
	// The menu's search box takes the design's field fill, not the page fill of the classic style.
	const searchBox = settingsMenu(page).locator(".ui-field-box").filter({ visible: true });
	await expect(searchBox).toHaveCSS("background-color", /^oklch\(1 0 0 \//);
	await expect(page.locator("main .ui-btn-primary").first()).toHaveCSS("background-image", /linear-gradient/);
	// The keyboard's mark shows on the gradient.
	const name = page.getByRole("textbox", { name: "Name", exact: true });
	await name.fill("Another name");
	await name.press("Tab");
	const save = page.getByRole("button", { name: "Save profile" });
	await expect(save).toBeFocused();
	await expect(save).toHaveCSS("outline-style", "solid");

	// The command palette opens over it.
	await page.keyboard.press("Control+k");
	const palette = page.getByTestId("command-palette");
	await expect(palette).toBeVisible();
	await expect(palette.locator(".ui-palette-panel")).toHaveCSS("border-radius", "18px");
	await page.keyboard.press("Escape");
	await expect(palette).toHaveCount(0);

	// A page with a list and a reader outside the mail views keeps its classic content on frosted glass.
	await page.goto("/screener");
	await expect(page.locator('[data-glass-reader="split"]')).toHaveAttribute("data-glass-sheet", "near");
	await expect(html(page)).not.toHaveAttribute("data-inbox", /.*/);

	// The rail goes back to the mail, which adds its own part of the design.
	await page
		.getByRole("link", { name: /^Inbox/ })
		.first()
		.click();
	await expect(page).toHaveURL(/\/inbox/);
	await expect(html(page)).toHaveAttribute("data-inbox", "glass");
	expect(errors).toEqual([]);
	await page.context().close();
});

test("a menu, a dialog and a toast are glass", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await page.goto("/inbox");
	await page
		.getByRole("link")
		.filter({ has: page.getByText(subject, { exact: true }) })
		.click({ timeout: 60_000 });
	await page.getByRole("button", { name: "More actions", exact: true }).click();
	const menu = page.getByRole("dialog", { name: "More actions" });
	await expect(menu).toHaveCSS("border-radius", "14px");
	await menu.getByRole("button", { name: "Report spam", exact: true }).click();
	await menu.getByRole("button", { name: "Report as spam", exact: true }).click();

	const dialog = page.getByRole("alertdialog");
	await expect(dialog).toHaveCSS("border-radius", "18px");
	await expect(dialog).not.toHaveCSS("box-shadow", "none");
	const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
	await expect(cancel).toBeFocused();
	await expect(cancel).toHaveCSS("border-radius", "10px");
	await dialog.getByRole("button").last().click();
	await expect(dialog).toHaveCount(0);

	const toast = page.locator(".kite-toast").filter({ has: page.getByRole("button", { name: "Undo" }) });
	await expect(toast).toBeVisible();
	expect(await style(toast, "backdrop-filter")).toContain("blur");
	await toast.getByRole("button", { name: "Undo" }).click();
	expect(errors).toEqual([]);
	await page.context().close();
});

/**
 * The notice's buttons in every state, in both designs, all styles, light and dark. A look is attributes on the page and
 * nothing else, so one notice shows them all before it runs out.
 */
async function expectReadableInEveryLook(notice: Locator, buttons: string[]) {
	for (const design of ["glass", "classic"])
		for (const look of ["kite", "lavender", "classic"])
			for (const theme of ["dark", "light"]) {
				await notice.page().evaluate(
					([designNow, lookNow, themeNow]) => {
						const root = document.documentElement;
						if (designNow === "glass") root.dataset.design = "glass";
						else delete root.dataset.design;
						root.dataset.style = lookNow;
						root.classList.toggle("dark", themeNow === "dark");
						root.classList.toggle("light", themeNow === "light");
					},
					[design, look, theme],
				);
				for (const name of buttons)
					await expectReadableStates(
						notice.getByRole("button", { name }),
						`${name} in the ${design} design, ${look} style, ${theme}`,
					);
			}
}

test("the sending bar's buttons are readable in every state, in light and dark", async ({ browser }) => {
	await setSendingSettings(user.api, { previewEnabled: false, undoSeconds: 30 });
	const { page, errors } = await openPage(browser);
	await page.goto("/inbox");
	await waitForStartupScreen(page);
	await page.keyboard.press("c");
	const to = page.getByLabel("To", { exact: true });
	await to.fill("lena@outside.test");
	await to.press("Enter");
	await page.getByLabel("Subject").fill(`${subject} held`);
	await page.getByRole("textbox", { name: "Message body" }).fill("Held until it is taken back.");
	await page.locator("[data-compose-sheet]").getByRole("button", { name: "Send", exact: true }).click();
	const bar = page.getByRole("status").filter({ hasText: /Sending in \d+s/ });
	await expect(bar).toBeVisible();

	await expectReadableInEveryLook(bar, ["Undo", "Send now"]);
	await bar.getByRole("button", { name: "Undo" }).click();
	await expect(page.getByLabel("Subject")).toHaveValue(`${subject} held`);
	expect(errors).toEqual([]);
	await page.context().close();
	await setSendingSettings(user.api, { undoSeconds: 0 });
});

test('Reload and the X of "Kite was updated" are readable in every state, in light and dark', async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	const version = { current: "deploy-1", requests: 0 };
	await page.route(VERSION_ROUTE, (route) => {
		version.requests += 1;
		return route.fulfill({ json: { version: version.current } });
	});
	await page.clock.install();
	// Settings has no message list, so the notice is a toast there.
	await openSettings(page);
	await waitForStartupScreen(page);
	await expect.poll(() => version.requests).toBeGreaterThan(0);
	version.current = "deploy-2";
	await page.clock.fastForward("01:01");
	await page.evaluate(() => window.dispatchEvent(new Event("focus")));
	const notice = page.locator(".kite-toast").filter({ hasText: "Kite was updated" });
	await expect(notice).toBeVisible();
	await expectReadableInEveryLook(notice, ["Reload", "Dismiss"]);
	await notice.getByRole("button", { name: "Dismiss" }).click();
	await expect(notice).toHaveCount(0);
	expect(errors).toEqual([]);
	await page.unrouteAll({ behavior: "wait" });
	await page.context().close();
});

test("on a narrow window a page outside the mail keeps the drawer, with New message beside it", async ({ browser }) => {
	const { page, errors } = await openPage(browser, { width: 900 });
	await openSettings(page);
	const menu = page.getByRole("button", { name: "Open menu", exact: true }).filter({ visible: true });
	await expect(menu).toHaveCount(1);
	await expect(page.getByRole("button", { name: "Compose new email", exact: true })).toBeVisible();
	await expect(page.locator('[data-glass-sheet="far"]')).toHaveCount(0);
	await menu.click();
	const drawer = page.getByRole("dialog", { name: "Menu" });
	await expect(drawer.locator('[data-glass-sheet="far"]')).toHaveCount(1);
	await page.keyboard.press("Escape");
	await expect(drawer).toHaveCount(0);
	await expect(menu).toBeFocused();

	// A page with a message list has both buttons in the list's header, and no second pair above it.
	await page.goto("/screener");
	await expect(page.getByText(/Nobody new is waiting/)).toBeVisible();
	await expect(menu).toHaveCount(1);
	await expect(page.getByRole("button", { name: "Compose new email", exact: true })).toHaveCount(1);

	// On a page that is not mail, New message brings the message being written forward, as it does beside the list.
	await page.goto("/settings/appearance");
	const compose = page.getByRole("button", { name: "Compose new email", exact: true });
	await compose.click();
	const composer = page.getByRole("region", { name: "Compose message" });
	await composer.getByLabel("Subject").fill("Kept while I look around");
	await composer.getByRole("button", { name: "Minimize composer" }).click();
	await compose.click();
	await expect(composer.getByRole("textbox", { name: "Message body" })).toBeFocused();
	await expect(composer.getByLabel("Subject")).toHaveValue("Kept while I look around");
	await composer.getByRole("button", { name: "Delete draft" }).click();
	await expect(composer).toHaveCount(0);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("on a phone the page is one sheet, over a glass tab bar and menu pill", async ({ browser }) => {
	const { page, errors } = await openPage(browser, { width: 390, height: 844, phone: true });
	// At night the classic theme turns a dark button with white text around, which the pill must not follow.
	await page.addInitScript(() => localStorage.setItem("kite-theme", "dark"));
	await openSettings(page);
	await expect(html(page)).toHaveClass(/(^| )dark( |$)/);
	// The page keeps its sheet here: its panels are only drawn from 768px.
	const sheet = page.locator('[data-glass-sheet="near"]');
	expect(await style(sheet, "background-color", "::before")).not.toBe("rgba(0, 0, 0, 0)");
	expect(await style(sheet, "content", "::before")).toBe('""');
	const tabs = page.getByRole("navigation", { name: "Primary" });
	await expect(tabs.getByRole("link", { name: "Mail" })).toBeVisible();
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

	const pill = page.getByRole("button", { name: "Appearance", exact: true });
	await expect(pill).toHaveCSS("color", "oklch(0.97 0.012 268)");
	await pill.click();
	const nav = page.getByRole("dialog", { name: "Settings menu" });
	await expect(nav).toHaveCSS("border-top-left-radius", "16px");
	await expect(nav.getByRole("link", { name: "Appearance", exact: true })).toHaveCSS("font-weight", "700");
	await page.keyboard.press("Escape");
	expect(errors).toEqual([]);
	await page.context().close();
});

test("each area's pages carry the root marker its own stylesheet is scoped to", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	for (const [path, area] of [
		["/settings/account", "settings"],
		["/calendar", "calendar"],
		["/booking", "calendar"],
		["/for-you", "assistant"],
		["/kite-activity", "assistant"],
		["/finance", "finance"],
		["/drive", "drive"],
	]) {
		await page.goto(path!);
		await expect(page.locator(`main [data-area="${area}"]`), path).toHaveCount(1, { timeout: 60_000 });
		await expect(page.locator("[data-area]"), path).toHaveCount(1);
	}
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the classic design has none of it", async ({ browser }) => {
	const { page, errors } = await openPage(browser, { design: "classic" });
	await openSettings(page);
	await expect(html(page)).not.toHaveAttribute("data-design", /.*/);
	await expect(page.locator(".glass-sky")).toHaveCount(0);
	await expect(page.locator("[data-glass-sheet]")).toHaveCount(0);
	expect(await style(panels(page).first(), "content", "::before")).toBe("none");
	await settingsMenu(page).getByRole("link", { name: "My account", exact: true }).click();
	await expect(page).toHaveURL(/\/settings\/account$/);
	await expect(page.locator("main .ui-btn-primary").first()).toHaveCSS("background-image", "none");
	expect(errors).toEqual([]);
	await page.context().close();
});
