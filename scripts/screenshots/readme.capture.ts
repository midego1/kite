import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import sharp from "sharp";
import { STORAGE_STATE } from "../../e2e/support/constants";
import { openMessage } from "../../e2e/support/helpers";
import { OPENED, THREAD } from "./demo-data";
import { DEMO_NOW, WARNING_MAIL, mockConnectedAccounts, resetDemoState, seedHeroData } from "./demo-hero-data";
import { mockAssistant } from "./demo-mocks";

// The README screenshots: one per feature, in light and in dark, as docs/assets/readme/<name>-<theme>.webp (the
// README picks one per reader with <picture>). The mail views are shot in the new inbox design with All mailboxes;
// the other pages have one design. Every shot is the same 1440x900 window, taken at 2x and saved 1600 px wide.
const OUT_DIR = "docs/assets/readme";
const WIDTH = 1600;

test.beforeAll(seedHeroData);
test.beforeEach(resetDemoState);

type Theme = "light" | "dark";
const THEMES: Theme[] = ["light", "dark"];

async function open(browser: Browser, theme: Theme) {
	const context = await browser.newContext({
		storageState: STORAGE_STATE,
		viewport: { width: 1440, height: 900 },
		deviceScaleFactor: 2,
		colorScheme: theme,
		// The glass design's sky drifts; a still sky makes the shot the same every time.
		reducedMotion: "reduce",
		timezoneId: "UTC",
	});
	await context.clock.setFixedTime(DEMO_NOW);
	await context.addInitScript((appearance) => {
		localStorage.removeItem("kite-style");
		localStorage.setItem("kite-theme", appearance);
		localStorage.setItem("kite-inbox-design", "glass");
		localStorage.setItem("kite-all-mailboxes", "true");
	}, theme);
	const page = await context.newPage();
	// The demo install has no sending provider, so there would be an "Operational alerts" notice in the shots.
	await page.route("**/api/admin/alerts/active", (route) =>
		route.fulfill({ json: { enabled: false, alerts: [], signature: null } }),
	);
	return page;
}

const body = (page: Page) => page.locator("iframe").first();

/** The message frame sizes itself to its document after it renders; a shot taken earlier cuts the body off. */
async function bodyShown(page: Page, text: RegExp) {
	await expect(body(page).contentFrame().getByText(text).first()).toBeVisible();
	await expect
		.poll(() =>
			body(page).evaluate((frame: HTMLIFrameElement) => {
				const root = frame.contentDocument?.documentElement;
				return !!root && root.scrollHeight > 0 && frame.contentWindow!.innerHeight >= root.scrollHeight;
			}),
		)
		.toBe(true);
}

async function openInboxMessage(page: Page, subject: string | RegExp) {
	await page.goto("/inbox");
	await openMessage(page, subject);
}

/** Takes the shot once the page has its data and fonts and nothing is still loading. */
async function capture(page: Page, name: string, theme: Theme) {
	await expect(page.locator("[data-loading-overlay]")).toHaveCSS("opacity", "0");
	await expect(page.getByRole("progressbar", { name: "Loading page" })).toHaveCount(0);
	await page.waitForLoadState("networkidle");
	await page.evaluate(() => document.fonts.ready);
	await expect(page.locator("html")).toHaveClass(new RegExp(`(^| )${theme}( |$)`));
	// Clicking a row can leave a list scrolled a little; shots start at its top.
	await page.evaluate(() => {
		for (const list of document.querySelectorAll("[data-density]")) list.scrollTop = 0;
	});
	// Whatever the pointer rests on would show its hover state.
	await page.mouse.move(1439, 899);
	await page.waitForTimeout(500);
	const png = await page.screenshot({ animations: "disabled", caret: "hide", type: "png" });
	await sharp(png)
		.resize({ width: WIDTH })
		.webp({ quality: 80, effort: 6, smartSubsample: true })
		.toFile(`${OUT_DIR}/${name}-${theme}.webp`);
	await page.context().close();
}

const visible = (locator: Locator) => expect(locator.first()).toBeVisible();

for (const theme of THEMES) {
	test(`inbox (${theme})`, async ({ browser }) => {
		const page = await open(browser, theme);
		await openInboxMessage(page, `Re: ${THREAD[0]!.subject}`);
		await visible(page.getByTestId("reader-mailbox"));
		await bodyShown(page, /the tour is in/);
		await capture(page, "inbox", theme);
	});

	test(`warning (${theme})`, async ({ browser }) => {
		const page = await open(browser, theme);
		await openInboxMessage(page, WARNING_MAIL.subject);
		await bodyShown(page, /payroll records/);
		await page.getByRole("main").getByRole("button", { name: "Why?" }).click();
		await capture(page, "warning", theme);
	});

	test(`command palette (${theme})`, async ({ browser }) => {
		const page = await open(browser, theme);
		await openInboxMessage(page, OPENED.subject);
		await bodyShown(page, /Happy to pair/);
		const search = page.getByRole("combobox", { name: "Search commands" });
		await expect(async () => {
			if (!(await search.isVisible())) await page.keyboard.press("Control+k");
			await expect(search).toBeVisible({ timeout: 2_000 });
		}).toPass();
		await visible(page.getByRole("tab", { name: /^This message\b/ }));
		await capture(page, "palette", theme);
	});

	test(`assistant (${theme})`, async ({ browser }) => {
		const page = await open(browser, theme);
		await mockAssistant(page);
		await openInboxMessage(page, OPENED.subject);
		await bodyShown(page, /Happy to pair/);
		const panel = page.getByRole("region", { name: "Email assistant" });
		await expect(async () => {
			if (!(await panel.isVisible())) await page.keyboard.press(".");
			await expect(panel).toBeVisible({ timeout: 3_000 });
		}).toPass();
		await panel.getByLabel("Previous chats").click();
		await panel.getByRole("button", { name: "Replying to Lena", exact: true }).click();
		const draft = panel.getByRole("region", { name: "Reply draft" });
		await expect(draft.getByRole("button", { name: "Approve to send" })).toBeInViewport();
		await expect(panel.getByRole("textbox", { name: "Message Kite AI" })).toBeEnabled();
		await capture(page, "assistant", theme);
	});

	test(`calendar (${theme})`, async ({ browser }) => {
		const page = await open(browser, theme);
		await page.goto("/calendar");
		await visible(page.getByRole("button", { name: /Design review: onboarding/ }));
		await capture(page, "calendar", theme);
	});

	test(`drive (${theme})`, async ({ browser }) => {
		const page = await open(browser, theme);
		await page.goto("/drive");
		await visible(page.getByText("Launch plan.pdf"));
		await visible(page.getByText("Brand assets"));
		await capture(page, "drive", theme);
	});

	test(`connected accounts (${theme})`, async ({ browser }) => {
		const page = await open(browser, theme);
		await mockConnectedAccounts(page);
		await page.goto("/settings/connected-accounts");
		await visible(page.getByText("demo.user@icloud.example"));
		await capture(page, "accounts", theme);
	});
}
