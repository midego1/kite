import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { STORAGE_STATE } from "./support/constants";
import { driveAccount, type DriveAccount } from "./support/drive";
import { apiContext, suppressMailboxTour } from "./support/helpers";
import { expectEveryModuleOn } from "./support/module-spec";
import { restoreModules, setModuleState } from "./support/modules";
import { openNavMore, turnShortcutsOff, widenGlassRail } from "./support/nav";

// Calendar and Drive are rows of their own in the mail menu: in both designs, with keyboard shortcuts on and off, in
// the sidebar, the narrow rail and the drawer, and gone while their module is off. The other module pages are not.

test.describe.configure({ mode: "serial" });

type Design = "classic" | "glass";
const DESIGNS: Design[] = ["classic", "glass"];

let account: DriveAccount;

test.beforeAll(async () => {
	test.setTimeout(300_000);
	const admin = await apiContext(STORAGE_STATE);
	await expectEveryModuleOn();
	account = await driveAccount(admin, "navm");
	await admin.dispose();
});

test.afterAll(async () => {
	await account?.api.dispose();
});

async function openPage(
	browser: Browser,
	design: Design,
	{ width = 1400, height = 900, shortcuts = true } = {},
): Promise<{ page: Page; errors: string[] }> {
	// The account's choice wins over the browser's, so both are set.
	const saved = await account.api.patch("/api/settings/layout", { data: { layout: { inboxDesign: design } } });
	expect(saved.ok(), await saved.text()).toBe(true);
	const context = await browser.newContext({
		storageState: await account.api.storageState(),
		viewport: { width, height },
	});
	await context.addInitScript((value) => localStorage.setItem("kite-inbox-design", value), design);
	const page = await context.newPage();
	await suppressMailboxTour(page);
	if (!shortcuts) await turnShortcutsOff(page);
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	return { page, errors };
}

/** The mail menu, wherever it is drawn: the sidebar, the icon rail or the open drawer. */
const menu = (page: Page): Locator => page.getByRole("navigation", { name: "Kite", exact: true });
const row = (page: Page, name: "Calendar" | "Drive") => menu(page).getByRole("link", { name, exact: true });
const modulePage = (page: Page, href: string) => menu(page).locator(`a[href="${href}"]`);

async function expectCurrent(page: Page, current: "Calendar" | "Drive" | null) {
	for (const name of ["Calendar", "Drive"] as const) {
		if (name === current) await expect(row(page, name)).toHaveAttribute("aria-current", "page");
		else await expect(row(page, name)).not.toHaveAttribute("aria-current", /.*/);
	}
}

for (const design of DESIGNS) {
	test(`${design}: Calendar and Drive are rows between Drafts and More, with the current one marked`, async ({
		browser,
	}) => {
		const { page, errors } = await openPage(browser, design);
		await page.goto("/inbox");
		await expect(row(page, "Calendar")).toHaveAttribute("href", "/calendar");
		await expect(row(page, "Drive")).toHaveAttribute("href", "/drive");
		await expectCurrent(page, null);
		// Booking and Money Watch stay in the command palette.
		await expect(modulePage(page, "/booking")).toHaveCount(0);
		await expect(modulePage(page, "/finance")).toHaveCount(0);

		const top = async (locator: Locator) => (await locator.boundingBox())!.y;
		const drafts = await top(menu(page).getByRole("link", { name: /^Drafts/ }));
		const calendar = await top(row(page, "Calendar"));
		const drive = await top(row(page, "Drive"));
		const more = await top(menu(page).getByRole("button", { name: "More", exact: true }));
		expect(drafts).toBeLessThan(calendar);
		expect(calendar).toBeLessThan(drive);
		expect(drive).toBeLessThan(more);

		await row(page, "Calendar").click();
		await expect(page).toHaveURL(/\/calendar/);
		await expectCurrent(page, "Calendar");
		// Bookings is a tab of the Calendar section.
		await page.goto("/booking");
		await expectCurrent(page, "Calendar");
		await row(page, "Drive").click();
		await expect(page).toHaveURL(/\/drive$/);
		await expectCurrent(page, "Drive");
		await page.goto("/drive/recent");
		await expectCurrent(page, "Drive");
		expect(errors).toEqual([]);
		await page.context().close();
	});

	test(`${design}: with keyboard shortcuts off each is listed once, and "More" lists the other module pages`, async ({
		browser,
	}) => {
		const { page } = await openPage(browser, design, { shortcuts: false });
		await openNavMore(page);
		await widenGlassRail(page);
		// A saved order from when "More" listed Drive and Calendar does not put them back there.
		await page.addInitScript(() => {
			for (const key of ["kite:nav:layout:2", "kite:nav:layout:rail:2"])
				localStorage.setItem(key, JSON.stringify({ main: [], more: ["/drive", "/calendar"] }));
		});
		await page.goto("/inbox");
		await expect(modulePage(page, "/booking")).toBeVisible();
		await expect(modulePage(page, "/finance")).toBeVisible();
		for (const name of ["Calendar", "Drive"] as const) {
			await expect(row(page, name)).toHaveCount(1);
			await expect(row(page, name)).toBeVisible();
		}
		await expect(page.locator('[data-reorder-id="/drive"], [data-reorder-id="/calendar"]')).toHaveCount(0);
		// Here Bookings has a row of its own, which is then the one that is current.
		await page.goto("/booking");
		await expect(row(page, "Calendar")).toBeVisible();
		await expectCurrent(page, null);
		await page.context().close();
	});

	test(`${design}: the narrow rail and the phone drawer have them too`, async ({ browser }) => {
		const { page } = await openPage(browser, design);
		await page.addInitScript(() => localStorage.setItem("kite-sidebar-minimal", "true"));
		await page.goto("/inbox");
		for (const name of ["Calendar", "Drive"] as const) {
			// The glass strip has the name under each icon; the classic rail has icons alone, named for assistive
			// technology, in 40px squares.
			await expect(row(page, name)).toHaveText(design === "glass" ? name : "");
			if (design === "glass") await expect(row(page, name).getByText(name, { exact: true })).toBeVisible();
			else expect((await row(page, name).boundingBox())!.width).toBeCloseTo(40, 0);
		}
		await page.context().close();

		const phone = await openPage(browser, design, { width: 390, height: 844 });
		await phone.page.goto("/inbox");
		await expect(menu(phone.page)).toHaveCount(0);
		await phone.page.getByRole("button", { name: "Open menu", exact: true }).filter({ visible: true }).click();
		const drawer = phone.page.getByRole("dialog", { name: "Menu" });
		await expect(row(phone.page, "Calendar")).toBeVisible();
		await row(phone.page, "Drive").click();
		await expect(phone.page).toHaveURL(/\/drive$/);
		await expect(drawer).toHaveCount(0);
		await phone.page.context().close();
	});
}

test("a module that is off, for the install or for this user, has no row", async ({ browser }) => {
	const admin = await apiContext(STORAGE_STATE);
	try {
		await setModuleState(admin, { modules: { drive: false } });
		const first = await openPage(browser, "classic");
		await first.page.goto("/inbox");
		await expect(row(first.page, "Calendar")).toBeVisible();
		await expect(row(first.page, "Drive")).toHaveCount(0);
		await first.page.context().close();

		await setModuleState(admin, {
			modules: { drive: true },
			access: [{ userId: account.id, moduleId: "calendar", allowed: false }],
		});
		const second = await openPage(browser, "glass", { shortcuts: false });
		await second.page.goto("/inbox");
		await expect(row(second.page, "Drive")).toBeVisible();
		await expect(row(second.page, "Calendar")).toHaveCount(0);
		await second.page.context().close();
	} finally {
		await restoreModules(admin, [account.id]);
		await admin.dispose();
	}
});
