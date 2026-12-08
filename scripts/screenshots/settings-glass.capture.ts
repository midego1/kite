import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import { STORAGE_STATE } from "../../e2e/support/constants";
import { apiContext, suppressMailboxTour } from "../../e2e/support/helpers";
import { mockSettingsData, seedSettingsData } from "./settings-demo-data";

// Review shots of Settings in the glass design for its pull requests, against the seeded e2e server, so only invented
// demo data appears. They are not shipped and not compared: they land in test-results/settings-glass/. Run with
//   KITE_SETTINGS_SHOTS=1 npx playwright test -c playwright.screenshots.config.ts scripts/screenshots/settings-glass.capture.ts
// KITE_SETTINGS_SHOTS_DESIGN=classic takes the same shots of the classic design, to compare two branches.
// KITE_SETTINGS_SHOTS_TALL=1 takes one tall shot of each page instead of the three window sizes.
const RECORD = process.env.KITE_SETTINGS_SHOTS === "1";
const DESIGN = process.env.KITE_SETTINGS_SHOTS_DESIGN === "classic" ? "classic" : "glass";
const TALL = process.env.KITE_SETTINGS_SHOTS_TALL === "1";
const ONLY = process.env.KITE_SETTINGS_SHOTS_ONLY?.split(",");
const OUT_DIR = path.join(process.cwd(), "test-results", "settings-glass");

const SIZES = TALL
	? [
			{ width: 1440, height: 2200 },
			{ width: 390, height: 2400 },
		]
	: [
			{ width: 1440, height: 900 },
			{ width: 1024, height: 768 },
			{ width: 390, height: 844 },
		];

type Shot = { name: string; path: string; open?: (page: Page) => Promise<void> };

const PAGES: Shot[] = [
	...[
		"account",
		"appearance",
		"security",
		"inbox",
		"composing",
		"notifications",
		"rules",
		"bounced-addresses",
		"connected-accounts",
		"app-passwords",
		"api-keys",
		"mcp-apps",
		"import",
		"export",
		"mailboxes",
		"about",
	].map((name) => ({ name, path: `/settings/${name}` })),
	{
		name: "rules-dialog",
		path: "/settings/rules",
		open: async (page) => {
			await page.getByRole("button", { name: "New rule" }).click();
			await expect(page.getByRole("dialog", { name: "New rule" })).toBeVisible();
		},
	},
	{
		name: "connect-dialog",
		path: "/settings/connected-accounts",
		open: async (page) => {
			await page.getByRole("button", { name: "Connect account" }).click();
			await expect(page.getByRole("dialog")).toBeVisible();
		},
	},
];

test.skip(!RECORD, "Run with KITE_SETTINGS_SHOTS=1");
test.beforeAll(async () => {
	if (!RECORD) return;
	await seedSettingsData();
	const api = await apiContext(STORAGE_STATE);
	await api.patch("/api/settings/layout", { data: { layout: { inboxDesign: DESIGN } } });
	await api.dispose();
});

for (const theme of ["light", "dark"] as const)
	for (const size of SIZES)
		test(`${DESIGN} ${theme} at ${size.width}`, async ({ browser }) => {
			const phone = size.width < 768;
			const context = await browser.newContext({
				storageState: STORAGE_STATE,
				viewport: size,
				colorScheme: theme,
				...(phone ? { isMobile: true, hasTouch: true } : {}),
			});
			await context.addInitScript(
				([themeValue, design]) => {
					localStorage.setItem("kite-theme", themeValue!);
					localStorage.setItem("kite-inbox-design", design!);
					localStorage.setItem("kite-sky-motion", "off");
				},
				[theme, DESIGN],
			);
			const page = await context.newPage();
			await suppressMailboxTour(page);
			await mockSettingsData(page);
			mkdirSync(OUT_DIR, { recursive: true });
			for (const shot of PAGES.filter((item) => !ONLY || ONLY.includes(item.name))) {
				await page.goto(shot.path);
				await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
				// Some pages poll, so network idle may never come.
				await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {});
				await shot.open?.(page);
				await page.evaluate(() => document.fonts.ready);
				await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
				await page.waitForTimeout(800);
				const png = await page.screenshot({ animations: "disabled", caret: "hide" });
				await sharp(png)
					.webp({ quality: 82 })
					.toFile(path.join(OUT_DIR, `${DESIGN}-${theme}-${size.width}-${shot.name}.webp`));
			}
			await context.close();
		});
