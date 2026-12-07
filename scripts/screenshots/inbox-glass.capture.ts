import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import sharp from "sharp";
import { STORAGE_STATE } from "../../e2e/support/constants";
import { openMessage } from "../../e2e/support/helpers";
import { OPENED, seedDemoData } from "./demo-data";

// Review shots of the glass inbox design for its pull requests (docs/kite-inbox on the plan branch), against the
// seeded e2e server, so only invented demo data appears. They are not shipped and not compared: they land in
// test-results/inbox-glass/ and are attached to the pull request. Run with
//   KITE_GLASS_SHOTS=1 npx playwright test -c playwright.screenshots.config.ts scripts/screenshots/inbox-glass.capture.ts
// Both themes are shot (`glass-light-…`, `glass-dark-…`). KITE_GLASS_SHOTS_DESIGN=classic takes the same shots of
// the classic design, to compare two branches.
const RECORD = process.env.KITE_GLASS_SHOTS === "1";
const DESIGN = process.env.KITE_GLASS_SHOTS_DESIGN === "classic" ? "classic" : "glass";
const OUT_DIR = path.join(process.cwd(), "test-results", "inbox-glass");
const THEMES = ["light", "dark"] as const;

const SIZES = [
	{ width: 1440, height: 900 },
	{ width: 1024, height: 768 },
	{ width: 800, height: 900 },
	{ width: 390, height: 844 },
];

test.skip(!RECORD, "Run with KITE_GLASS_SHOTS=1");
test.beforeAll(async () => {
	if (RECORD) await seedDemoData();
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
		await page.goto(`/inbox?inbox=${DESIGN}`);
		await expect(page.getByRole("main").getByText(OPENED.subject).first()).toBeVisible();
		await shot("list");
		// Where the menu is an overlay (a phone, and in the glass design a narrow window), it is shot open too.
		const menu = page.getByRole("button", { name: "Open menu", exact: true }).filter({ visible: true });
		if ((await menu.count()) > 0) {
			await menu.first().click();
			await expect(page.getByRole("dialog", { name: "Menu" })).toBeVisible();
			await shot("menu");
			await page.keyboard.press("Escape");
			await expect(page.getByRole("dialog", { name: "Menu" })).toHaveCount(0);
		}
		await openMessage(page, OPENED.subject);
		await expect(page.locator("iframe").first().contentFrame().locator("body")).not.toBeEmpty();
		await shot("open");
		await context.close();
	});
}
