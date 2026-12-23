import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { STORAGE_STATE } from "../../e2e/support/constants";
import { OPENED, THREAD } from "./demo-data";
import {
	DRIVE_UPLOAD,
	DEMO_NOW,
	WARNING_MAIL,
	WRITE_REQUEST,
	mockConnectedAccounts,
	resetDemoState,
	seedHeroData,
	startDemoModel,
} from "./demo-hero-data";
import { OVERLAY_SCRIPT } from "./demo-overlay";
import { Screencast } from "./screencast";

// Records the README's feature tour against the isolated, seeded e2e server, so only invented demo data appears.
// Run it with `npm run demo:record`; a plain `npm run screenshots` skips it. The tour is played once in light (the
// MP4 and the light preview) and once in dark (the dark preview). The scenes are the real app in the new inbox
// design; only the connected accounts list and the model answers are stand-ins.
const RECORD = process.env.KITE_RECORD_DEMO === "1";
const VIEWPORT = { width: 1280, height: 800 };
/** The page renders at 2x; the screencast still delivers frames at the viewport's size in CSS pixels. */
const SCALE = 2;

type Theme = "light" | "dark";

let restoreModel: (() => Promise<void>) | undefined;

test.describe("demo recording", () => {
	test.skip(!RECORD, "Set KITE_RECORD_DEMO=1 (npm run demo:record) to record the demo");
	test.beforeAll(async () => {
		await seedHeroData();
		restoreModel = await startDemoModel();
	});
	test.afterAll(async () => {
		await restoreModel?.();
	});

	for (const theme of ["light", "dark"] as const) {
		test(`the README tour (${theme})`, async ({ browser }) => {
			test.setTimeout(1_800_000);
			await resetDemoState();
			await warmUp(browser, theme);
			const { page, film } = await openTour(browser, theme);
			const director = new Director(page, film);
			try {
				await scenes(director, theme);
			} finally {
				// A failed run still leaves its frames and manifest behind, to see where it went wrong.
				await film.stop();
				await page.context().close();
			}
		});
	}
});

const THREAD_ROW = `Re: ${THREAD[0]!.subject}`;
const ADMIN_ALERTS = { enabled: false, alerts: [], signature: null };

async function newContext(browser: Browser, theme: Theme, scale: number) {
	const context = await browser.newContext({
		storageState: STORAGE_STATE,
		viewport: VIEWPORT,
		deviceScaleFactor: scale,
		colorScheme: theme,
		// The glass design's sky drifts all the time; held still, the preview stays small and the text sharp.
		reducedMotion: "reduce",
		timezoneId: "UTC",
	});
	await context.clock.setFixedTime(DEMO_NOW);
	await context.addInitScript((appearance) => {
		if (sessionStorage.getItem("hero-started")) return;
		sessionStorage.setItem("hero-started", "1");
		localStorage.removeItem("kite-style");
		localStorage.setItem("kite-theme", appearance);
		localStorage.setItem("kite-inbox-design", "glass");
		localStorage.setItem("kite-all-mailboxes", "true");
	}, theme);
	return context;
}

/** Under `vite dev` every route compiles on its first visit; visiting them once keeps that out of the film. */
async function warmUp(browser: Browser, theme: Theme) {
	const context = await newContext(browser, theme, 1);
	const page = await context.newPage();
	for (const route of ["/calendar", "/drive", "/settings/connected-accounts", "/inbox"]) {
		await page.goto(route);
		await expect(page.getByRole("main").first()).toBeVisible({ timeout: 240_000 });
		await page.waitForLoadState("networkidle");
	}
	await mailRow(page, OPENED.subject).click();
	await expect(page.getByTestId("reader-mailbox")).toBeVisible({ timeout: 120_000 });
	await page.locator(".glass-reader-bar").getByRole("button", { name: /^Reply/ }).click();
	await expect(page.getByRole("textbox", { name: "Message body" })).toBeVisible({ timeout: 120_000 });
	await context.close();
	await resetDemoState();
}

async function openTour(browser: Browser, theme: Theme) {
	const context = await newContext(browser, theme, SCALE);
	await context.addInitScript(OVERLAY_SCRIPT);
	const page = await context.newPage();
	// The demo install has no sending provider, so there would be an "Operational alerts" notice.
	await page.route("**/api/admin/alerts/active", (route) => route.fulfill({ json: ADMIN_ALERTS }));
	return { page, film: new Screencast(page, `test-results/demo-${theme}`) };
}

/** Moves a drawn pointer like a hand would: eased, never in a straight robotic line, and records it all. */
class Director {
	private x = VIEWPORT.width * 0.62;
	private y = VIEWPORT.height * 0.55;

	constructor(
		readonly page: Page,
		readonly film: Screencast,
	) {}

	/** Shows the pointer where the next glide starts. */
	parkPointer() {
		return this.page.mouse.move(this.x, this.y);
	}

	pause(ms: number) {
		return this.page.waitForTimeout(ms);
	}

	async caption(text: string | null, place: "top" | "bottom" = "bottom") {
		this.film.mark(text ?? "(no caption)");
		await this.offCamera(() =>
			this.page.evaluate(
				([value, where]) =>
					(window as unknown as { __heroCaption: (text: string | null, place: string) => void }).__heroCaption(
						value,
						where!,
					),
				[text, place] as const,
			),
		);
	}

	/** Eased and slightly arced, as a wrist moves. Paced by the clock, so a busy machine skips points, not time. */
	async glideTo(x: number, y: number, ms = 600) {
		const [fromX, fromY] = [this.x, this.y];
		const bend = Math.min(50, Math.hypot(x - fromX, y - fromY) * 0.1);
		const started = Date.now();
		for (let t = 0; t < 1; ) {
			t = Math.min(1, (Date.now() - started) / ms);
			const eased = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
			const lift = Math.sin(Math.PI * eased) * bend;
			await this.page.mouse.move(fromX + (x - fromX) * eased, fromY + (y - fromY) * eased - lift);
			await this.page.waitForTimeout(8);
		}
		[this.x, this.y] = [x, y];
	}

	/** Types `text` into a field at about `charsPerSecond`, paced by the clock like `glideTo`. */
	async type(field: Locator, text: string, charsPerSecond = 38) {
		const started = Date.now();
		for (let shown = 0; shown < text.length; ) {
			shown = Math.min(text.length, Math.ceil(((Date.now() - started) / 1000) * charsPerSecond));
			await field.fill(text.slice(0, shown));
			await this.page.waitForTimeout(16);
		}
	}

	async glide(target: Locator, ms?: number, offset = { x: 0.5, y: 0.5 }) {
		// Finding the target takes a few round trips while nothing moves on screen; they are left out.
		const box = await this.offCamera(async () => {
			await target.scrollIntoViewIfNeeded();
			return target.boundingBox();
		});
		if (!box) throw new Error("Cannot move the pointer to an element that is not visible");
		await this.glideTo(box.x + box.width * offset.x, box.y + box.height * offset.y, ms);
	}

	async click(target: Locator, ms?: number) {
		await this.glide(target, ms);
		await this.pause(120);
		await this.page.mouse.down();
		await this.pause(70);
		await this.page.mouse.up();
	}

	/** Waits for the app off camera: the film jumps from just before the wait to just after it. */
	async offCamera<T>(work: () => Promise<T>): Promise<T> {
		this.film.cut();
		try {
			return await work();
		} finally {
			this.film.resume();
		}
	}

	async setTheme(theme: Theme) {
		await this.page.evaluate(async (value) => {
			const apply = () => {
				localStorage.setItem("kite-theme", value);
				document.documentElement.classList.toggle("dark", value === "dark");
				document.documentElement.classList.toggle("light", value !== "dark");
				window.dispatchEvent(new CustomEvent("kite:theme-changed", { detail: value }));
			};
			const style = document.createElement("style");
			style.textContent =
				"::view-transition-old(root),::view-transition-new(root){animation-duration:.7s;animation-timing-function:ease-in-out}";
			document.head.appendChild(style);
			if (!("startViewTransition" in document)) return apply();
			await document.startViewTransition(apply).finished;
			style.remove();
		}, theme);
	}
}

/** The film's Drive upload: big enough for the progress to show, filler bytes. */
function uploadFile() {
	const file = path.resolve("test-results", "demo-upload", DRIVE_UPLOAD);
	mkdirSync(path.dirname(file), { recursive: true });
	if (!existsSync(file)) writeFileSync(file, Buffer.alloc(24 * 1024 * 1024, 32));
	return file;
}

/** Waits until the page shows its data, with the startup splash gone. */
async function settled(page: Page) {
	await expect(page.locator("[data-loading-overlay]")).toHaveCSS("opacity", "0", { timeout: 120_000 });
	await expect(page.getByRole("progressbar", { name: "Loading page" })).toHaveCount(0, { timeout: 120_000 });
	await page.waitForLoadState("networkidle");
	await page.evaluate(() => document.fonts.ready);
}

function mailRow(page: Page, subject: string) {
	return page.locator("[data-message-row]").filter({ hasText: subject }).first();
}

/** The scenes, in order. `film.clip()` marks the moments the animated preview in the README is made of. */
async function scenes(d: Director, theme: Theme) {
	const { page, film } = d;
	const offCamera = d.offCamera.bind(d);
	const reader = page.getByRole("main");

	// 1. The inbox: every mailbox in one list.
	await page.goto("/inbox");
	await expect(mailRow(page, THREAD_ROW)).toBeVisible({ timeout: 120_000 });
	await settled(page);
	await d.parkPointer();
	await film.start(VIEWPORT);
	await d.pause(300);
	await d.caption("Every mailbox on your domains, in one inbox");
	film.clip();
	await d.glide(page.getByRole("tablist", { name: "Mailboxes", exact: true }), 800, { x: 0.5, y: 0.6 });
	await d.pause(600);
	await d.click(mailRow(page, THREAD_ROW), 700);
	await offCamera(async () => {
		await expect(page.getByTestId("reader-mailbox")).toBeVisible();
		await expect(page.getByTitle("Message body").first().contentFrame().getByText(/the tour is in/)).toBeVisible();
	});
	await d.pause(1300);
	film.clipEnd();
	await d.pause(600);

	// 2. The command palette.
	await d.caption("Every action is a Ctrl+K away");
	const search = page.getByRole("combobox", { name: "Search commands" });
	film.clip();
	await page.keyboard.press("Control+k");
	await offCamera(() => expect(search).toBeVisible());
	await d.pause(1100);
	await d.type(search, "summ", 9);
	await d.pause(700);
	film.clipEnd();

	// 3. AI that helps when asked, and sends nothing by itself.
	await d.click(page.getByRole("option", { name: /^Summarize conversation/ }), 450);
	const summary = page.getByRole("region", { name: "AI summary" });
	await offCamera(() => expect(summary).toContainText("Next steps"));
	await d.caption("Summaries when you ask for them");
	film.clip();
	await d.glide(summary, 600, { x: 0.45, y: 0.6 });
	await d.pause(1500);
	film.clipEnd();
	await d.pause(500);
	await d.click(page.locator(".glass-reader-bar").getByRole("button", { name: /^Reply/ }), 650);
	const body = page.getByRole("textbox", { name: "Message body" });
	await offCamera(() => expect(body).toHaveAttribute("contenteditable", "true"));
	await d.caption("AI drafts a reply. Only you send it.", "top");
	await d.click(page.getByRole("button", { name: "Write with Kite" }), 550);
	const panel = page.getByRole("dialog", { name: "Write with Kite" });
	const request = panel.getByLabel("What should this email say?");
	await offCamera(() => expect(request).toBeEditable());
	await d.type(request, WRITE_REQUEST);
	await d.click(panel.getByRole("button", { name: "Write", exact: true }), 400);
	await offCamera(() => expect(panel.getByRole("button", { name: "Insert", exact: true })).toBeVisible());
	await d.pause(1200);
	await d.click(panel.getByRole("button", { name: "Insert", exact: true }), 450);
	await offCamera(() => expect(body).toContainText("FAQ"));
	await d.pause(1500);
	// Closing keeps the reply as a draft.
	await d.click(page.getByRole("button", { name: "Close composer" }).filter({ visible: true }).first(), 450);
	await offCamera(() => expect(body).toHaveCount(0));

	// 4. A warning in plain words, and on to the next message.
	await d.caption("Risky mail says so, in plain words");
	await d.click(mailRow(page, WARNING_MAIL.subject), 600);
	const why = reader.getByRole("button", { name: "Why?" });
	await offCamera(() => expect(why).toBeVisible());
	film.clip();
	await d.pause(700);
	await d.click(why, 600);
	await d.pause(1800);
	film.clipEnd();
	await d.pause(400);
	await d.click(page.locator(".reader-toolbar").getByRole("button", { name: /^Move to trash/ }), 600);
	await offCamera(() => expect(reader.getByRole("heading", { level: 1, name: WARNING_MAIL.subject })).toHaveCount(0));
	await d.pause(900);

	// 5. Calendar.
	await offCamera(async () => {
		await page.goto("/calendar");
		await expect(page.getByRole("button", { name: /Design review: onboarding/ }).first()).toBeVisible();
		await settled(page);
	});
	await d.caption("A calendar with booking pages, built in");
	film.clip();
	await d.glide(page.getByRole("button", { name: /Customer call: Contoso/ }).first(), 800);
	await d.pause(1200);
	film.clipEnd();
	await d.pause(600);

	// 6. Drive.
	await offCamera(async () => {
		await page.goto("/drive");
		await expect(page.getByText("Launch plan.pdf").first()).toBeVisible();
		await settled(page);
	});
	await d.caption("Drive keeps your files next to your mail");
	const chooser = page.waitForEvent("filechooser");
	film.clip();
	await d.click(page.getByRole("button", { name: "Upload files" }).filter({ visible: true }).first(), 650);
	// A file on disk is handed over by path; a buffer would be copied through the protocol for seconds.
	await offCamera(async () => (await chooser).setFiles(uploadFile()));
	await d.pause(1100);
	await offCamera(() =>
		expect(page.getByRole("region", { name: "Uploads" }).getByLabel("Uploaded")).toBeVisible({ timeout: 300_000 }),
	);
	await d.pause(900);
	film.clipEnd();
	await d.pause(400);

	// 7. Connected accounts.
	// Only from here on, so the stand-in accounts do not also show up in the inbox's menu.
	await mockConnectedAccounts(page);
	await offCamera(async () => {
		await page.goto("/settings/connected-accounts");
		await expect(page.getByText("demo.user@icloud.example").first()).toBeVisible({ timeout: 120_000 });
		await settled(page);
	});
	await d.caption("Bring your Gmail and iCloud along");
	await d.glide(page.getByText("demo.user@icloud.example").first(), 800);
	await d.pause(1800);

	// 8. Light and dark.
	await page.unroute("**/api/external-accounts");
	await offCamera(async () => {
		await page.goto("/inbox");
		await expect(mailRow(page, OPENED.subject)).toBeVisible({ timeout: 120_000 });
		await settled(page);
		await mailRow(page, OPENED.subject).click();
		await expect(page.getByTitle("Message body").contentFrame().getByText(/Happy to pair/)).toBeVisible();
		await settled(page);
	});
	await d.caption("Light or dark, as you like");
	film.clip();
	await d.pause(800);
	await d.setTheme(theme === "light" ? "dark" : "light");
	await d.pause(1500);
	film.clipEnd();
	await d.caption("Kite · open source mail on your own Cloudflare");
	await d.pause(2600);
}
