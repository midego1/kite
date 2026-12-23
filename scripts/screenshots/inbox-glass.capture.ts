import { mkdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import { STORAGE_STATE } from "../../e2e/support/constants";
import { apiContext, openMessage, setSendingSettings } from "../../e2e/support/helpers";
import { openMailSearch } from "../../e2e/support/list-header";
import { OPENED, seedDemoData } from "./demo-data";

// Review shots of the glass inbox design for its pull requests (docs/kite-inbox on the plan branch), against the
// seeded e2e server, so only invented demo data appears. They are not shipped and not compared: they land in
// test-results/inbox-glass/ and are attached to the pull request. Run with
//   KITE_GLASS_SHOTS=1 npx playwright test -c playwright.screenshots.config.ts scripts/screenshots/inbox-glass.capture.ts
// Both themes are shot (`glass-light-…`, `glass-dark-…`). KITE_GLASS_SHOTS_DESIGN=classic takes the same shots of
// the classic design, to compare two branches, and KITE_GLASS_SHOTS_DESIGN=poc of the original prototype
// (docs/kite-inbox, light only), to compare the app with the design. The glass run also shoots the list, a message
// and the lanes right to left, in Arabic (`glass-arabic-…`).
const RECORD = process.env.KITE_GLASS_SHOTS === "1";
const ASKED = process.env.KITE_GLASS_SHOTS_DESIGN;
const DESIGN = ASKED === "classic" || ASKED === "poc" ? ASKED : "glass";
const POC = pathToFileURL(path.join(process.cwd(), "docs", "kite-inbox", "kite-inbox-poc.html")).href;
const OUT_DIR = path.join(process.cwd(), "test-results", "inbox-glass");
const THEMES = DESIGN === "poc" ? (["light"] as const) : (["light", "dark"] as const);

const SIZES = [
	{ width: 1440, height: 900 },
	{ width: 1024, height: 768 },
	{ width: 800, height: 900 },
	{ width: 390, height: 844 },
];

/** The list, the menu where it is an overlay, a search with matches and one without. */
async function shootList(page: Page, shot: (name: string) => Promise<void>, word: string) {
	await shot("list");
	// Where the menu is an overlay (a phone, and in the glass design a narrow window), it is shot open too.
	const menu =
		DESIGN === "poc"
			? page.locator("#menuBtn").filter({ visible: true })
			: page.getByRole("button", { name: "Open menu", exact: true }).filter({ visible: true });
	if ((await menu.count()) > 0) {
		await menu.first().click();
		if (DESIGN !== "poc") await expect(page.getByRole("dialog", { name: "Menu" })).toBeVisible();
		await shot("menu");
		await page.keyboard.press("Escape");
		if (DESIGN !== "poc") await expect(page.getByRole("dialog", { name: "Menu" })).toHaveCount(0);
	}
	// The classic field is an icon until tapped on a phone, so it has no search shots.
	if (DESIGN === "classic") return;
	const field = DESIGN === "poc" ? page.locator("#q") : await openMailSearch(page);
	await field.fill(word);
	await shot("search");
	await field.fill("zzzz nothing");
	await shot("search-none");
	await field.fill("");
	await field.blur();
}

/** Side by side: the lanes, and a message open beside them (or in their place below 1200px). */
async function shootLanes(page: Page, shot: (name: string) => Promise<void>) {
	if (DESIGN === "classic") return;
	await page.goto(DESIGN === "poc" ? `${POC}?view=lanes` : "/inbox?inbox=glass&view=lanes");
	const rows =
		DESIGN === "poc"
			? page.locator(".row-main")
			: page.getByRole("group", { name: "Mailboxes side by side" }).locator("[data-message-row] a[href]");
	await expect(rows.first()).toBeVisible();
	if (DESIGN === "glass") await expect(page.locator("[data-lane-count]").first()).toBeVisible();
	await shot("lanes");
	await rows.first().click();
	if (DESIGN === "glass") await expect(page.locator("iframe").first().contentFrame().locator("body")).not.toBeEmpty();
	await shot("lanes-open");
}

/** The composer with an address problem, the send bar over a snooze notice, and the help dialog. */
async function composeShots(page: Page, shot: (name: string) => Promise<void>) {
	const api = await apiContext(STORAGE_STATE);
	await setSendingSettings(api, { previewEnabled: false, undoSeconds: 30 });
	await api.dispose();
	const composer = page.getByRole("region", { name: "Compose message" });
	await expect(async () => {
		await page.keyboard.press("c");
		await expect(composer).toBeVisible({ timeout: 3_000 });
	}).toPass({ timeout: 30_000 });
	const to = composer.getByLabel("To", { exact: true });
	await to.fill("sofia@northwind");
	await to.press("Enter");
	await composer.getByLabel("Subject").fill("Notes from Thursday");
	await composer
		.getByRole("textbox", { name: "Message body" })
		.fill("Hi Sofia, here are the notes. The venue is booked for the 14th.");
	const send = composer.getByRole("button", { name: "Send", exact: true });
	await send.click();
	await expect(composer.getByRole("alert")).toBeVisible();
	await shot("compose");

	await composer.getByRole("button", { name: "Remove sofia@northwind" }).click();
	await to.fill("sofia@northwind.test");
	await to.press("Enter");
	await send.click();
	const bar = page.getByRole("status").filter({ hasText: /Sending in \d+s/ });
	await expect(bar).toBeVisible();
	// A phone has the actions in a bar at the bottom, with the list off screen.
	const actions = (page.viewportSize()?.width ?? 0) < 768 ? page : page.locator(".glass-reader-bar");
	await actions
		.getByRole("button", { name: /^Snooze/ })
		.filter({ visible: true })
		.first()
		.click();
	await page
		.getByRole("group", { name: "Snooze until" })
		.getByRole("button", { name: /^Tomorrow/ })
		.click();
	const snoozed = page.getByRole("status").filter({ hasText: "Snoozed until" });
	await expect(snoozed).toBeVisible();
	await shot("toasts");
	// Both are taken back, so the next theme and size start from the same mail.
	await snoozed.getByRole("button", { name: "Undo" }).click();
	await bar.getByRole("button", { name: "Undo" }).click();
	await composer.getByRole("button", { name: "Delete draft" }).click();
	await expect(composer).toHaveCount(0);

	await page.keyboard.press("?");
	await expect(page.getByRole("dialog", { name: "Keyboard Shortcuts" })).toBeVisible();
	await shot("help");
}

test.skip(!RECORD, "Run with KITE_GLASS_SHOTS=1");
test.beforeAll(async () => {
	if (RECORD && DESIGN !== "poc") await seedDemoData();
});

for (const { theme, size } of THEMES.flatMap((theme) => SIZES.map((size) => ({ theme, size })))) {
	test(`${DESIGN} ${theme} at ${size.width}`, async ({ browser }) => {
		const phone = size.width < 768;
		const context = await browser.newContext({
			storageState: STORAGE_STATE,
			viewport: size,
			colorScheme: theme,
			...(phone ? { isMobile: true, hasTouch: true } : {}),
		});
		await context.addInitScript((value) => localStorage.setItem("kite-theme", value), theme);
		const page = await context.newPage();
		await page.route("**/api/admin/alerts/active", (route) =>
			route.fulfill({ json: { enabled: false, alerts: [], signature: null } }),
		);
		mkdirSync(OUT_DIR, { recursive: true });
		const shot = async (name: string) => {
			await page.evaluate(() => document.fonts.ready);
			// The startup screen fades out over the app; a shot waits until it is gone.
			await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
			await page.waitForTimeout(1_000);
			const png = await page.screenshot({ animations: "disabled" });
			await sharp(png)
				.webp({ quality: 82 })
				.toFile(path.join(OUT_DIR, `${DESIGN}-${theme}-${size.width}-${name}.webp`));
		};
		if (DESIGN === "poc") {
			await page.goto(POC);
			await expect(page.locator(".row-main").first()).toBeVisible();
			await shootList(page, shot, "invoice");
			await page.locator(".row-main").first().click();
			await shot("open");
			await shootLanes(page, shot);
		} else {
			await page.goto(`/inbox?inbox=${DESIGN}`);
			await expect(page.getByRole("main").getByText(OPENED.subject).first()).toBeVisible();
			await shootList(page, shot, OPENED.subject);
			await openMessage(page, OPENED.subject);
			await expect(page.locator("iframe").first().contentFrame().locator("body")).not.toBeEmpty();
			await shot("open");
			if (DESIGN === "glass") await composeShots(page, shot);
			await shootLanes(page, shot);
		}
		await context.close();
	});
}

// Selectors by data attribute: the interface's own words are Arabic here.
for (const size of DESIGN === "glass" ? SIZES : []) {
	test(`glass arabic at ${size.width}`, async ({ browser }) => {
		const phone = size.width < 768;
		const context = await browser.newContext({
			storageState: STORAGE_STATE,
			viewport: size,
			...(phone ? { isMobile: true, hasTouch: true } : {}),
		});
		await context.addInitScript(() => {
			localStorage.setItem("kite-layout-sync", "off");
			localStorage.setItem("kite-interface-language", "ar");
			localStorage.setItem("kite-theme", "light");
		});
		const page = await context.newPage();
		await page.route("**/api/admin/alerts/active", (route) =>
			route.fulfill({ json: { enabled: false, alerts: [], signature: null } }),
		);
		mkdirSync(OUT_DIR, { recursive: true });
		const shot = async (name: string) => {
			await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
			await page.evaluate(() => document.fonts.ready);
			await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
			await page.waitForTimeout(1_000);
			const png = await page.screenshot({ animations: "disabled" });
			await sharp(png)
				.webp({ quality: 82 })
				.toFile(path.join(OUT_DIR, `glass-arabic-${size.width}-${name}.webp`));
		};
		const row = page.locator("[data-message-row]", { hasText: OPENED.subject }).first();
		await page.goto("/inbox?inbox=glass&view=list");
		await expect(row).toBeVisible();
		await shot("list");
		await row.locator("a[href]").click();
		await expect(page.locator("iframe").first().contentFrame().locator("body")).not.toBeEmpty();
		await shot("open");
		await page.goto("/inbox?inbox=glass&view=lanes");
		await expect(page.locator("[data-lane-count]").first()).toBeVisible();
		await shot("lanes");
		await context.close();
	});
}
