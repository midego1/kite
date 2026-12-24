import { expect, test, type Browser, type BrowserContextOptions, type Locator, type Page } from "@playwright/test";
import sharp, { type Sharp } from "sharp";
import { STORAGE_STATE } from "../../e2e/support/constants";
import { apiContext, openMessage } from "../../e2e/support/helpers";
import { OPENED, THREAD } from "./demo-data";
import { DEMO_NOW, WARNING_MAIL, dateNotes, mockConnectedAccounts, resetDemoState, seedHeroData } from "./demo-hero-data";
import { mockAssistant } from "./demo-mocks";

// The README screenshots: one per feature, in light and in dark, as docs/assets/readme/<name>-<theme>.webp (the
// README picks one per reader with <picture>). All in the new inbox design, the mail views with All mailboxes. Every
// shot is the same 1440x900 window, taken at 2x and saved 1600 px wide; the phone picture is two screens side by side on
// a see-through canvas of that same size.
const OUT_DIR = "docs/assets/readme";
const WIDTH = 1600;

test.beforeAll(seedHeroData);
test.beforeEach(resetDemoState);

type Theme = "light" | "dark";
const THEMES: Theme[] = ["light", "dark"];

async function open(browser: Browser, theme: Theme, device: BrowserContextOptions = {}) {
	const context = await browser.newContext({
		storageState: STORAGE_STATE,
		viewport: { width: 1440, height: 900 },
		deviceScaleFactor: 2,
		colorScheme: theme,
		// The glass design's sky drifts; a still sky makes the shot the same every time.
		reducedMotion: "reduce",
		timezoneId: "UTC",
		...device,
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

/** Takes a shot once the page has its data and fonts and nothing is still loading. */
async function takeShot(page: Page, theme: Theme) {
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
	const { width, height } = page.viewportSize()!;
	await page.mouse.move(width - 1, height - 1);
	await page.waitForTimeout(500);
	const png = await page.screenshot({ animations: "disabled", caret: "hide", type: "png" });
	await page.context().close();
	return png;
}

const save = (image: Sharp, name: string, theme: Theme) =>
	image.webp({ quality: 80, effort: 6, smartSubsample: true }).toFile(`${OUT_DIR}/${name}-${theme}.webp`);

async function capture(page: Page, name: string, theme: Theme) {
	await save(sharp(await takeShot(page, theme)).resize({ width: WIDTH }), name, theme);
}

const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true };
/** A phone's screen on the canvas: as tall as fits, with round corners and a thin edge. */
const SCREEN = { width: 453, height: 980, radius: 46 };

async function phoneScreen(png: Buffer) {
	const { width, height, radius } = SCREEN;
	const frame = (style: string, inset = 0) =>
		Buffer.from(
			`<svg width="${width}" height="${height}"><rect x="${inset}" y="${inset}" width="${width - 2 * inset}" height="${height - 2 * inset}" rx="${radius - inset}" ${style}/></svg>`,
		);
	return sharp(png)
		.resize({ width, height, fit: "cover", position: "top" })
		.composite([
			{ input: frame('fill="none" stroke="#7d8597" stroke-width="4"', 2) },
			{ input: frame('fill="#fff"'), blend: "dest-in" },
		])
		.png()
		.toBuffer();
}

const NOTE = "Told support the beta opens on Monday, so they know who is coming.";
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

	test(`conversation (${theme})`, async ({ browser }) => {
		const page = await open(browser, theme);
		await openInboxMessage(page, `Re: ${THREAD[0]!.subject}`);
		await bodyShown(page, /the tour is in/);
		const notes = `/api/messages/${new URL(page.url()).pathname.split("/").pop()}/notes`;
		const api = await apiContext(STORAGE_STATE);
		try {
			const added = await api.post(notes, { data: { body: NOTE } });
			expect(added.ok(), await added.text()).toBe(true);
			dateNotes();
			const first = page.getByRole("button", { name: /Here is the first cut/ });
			await page.reload();
			await bodyShown(page, /the tour is in/);
			await visible(page.getByText(NOTE));
			await visible(first);
			await page.getByRole("button", { name: "Hide email list" }).click();
			await capture(page, "conversation", theme);
		} finally {
			const listed = (await (await api.get(notes)).json()) as { notes: { id: string }[] };
			for (const { id } of listed.notes) await api.delete(`${notes}/${id}`);
			await api.dispose();
		}
	});

	test(`side by side (${theme})`, async ({ browser }) => {
		const page = await open(browser, theme);
		await page.goto("/inbox?view=lanes");
		const lanes = page.getByRole("group", { name: "Mailboxes side by side" });
		await visible(lanes.getByText("Is there a plan for small teams?"));
		await visible(lanes.getByText("Signed pilot agreement"));
		await capture(page, "side-by-side", theme);
	});

	test(`phone (${theme})`, async ({ browser }) => {
		const list = await open(browser, theme, PHONE);
		await list.goto("/inbox");
		await visible(list.getByText(THREAD[0]!.subject));
		const listShot = await takeShot(list, theme);
		const reader = await open(browser, theme, PHONE);
		await openInboxMessage(reader, OPENED.subject);
		await bodyShown(reader, /Happy to pair/);
		const readerShot = await takeShot(reader, theme);
		const canvas = sharp({
			create: { width: WIDTH, height: 1000, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
		}).composite([
			{ input: await phoneScreen(listShot), left: 270, top: 10 },
			{ input: await phoneScreen(readerShot), left: 877, top: 10 },
		]);
		await save(canvas, "phone", theme);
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
