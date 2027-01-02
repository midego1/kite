import { expect, type Browser, type Locator, type Page } from "@playwright/test";
import { STORAGE_STATE } from "../../e2e/support/constants";
import { OVERLAY_SCRIPT } from "./demo-overlay";
import { Screencast } from "./screencast";

// What the tour (demo.capture.ts) and the README's clips (clips.capture.ts) share: a page in the new inbox design with
// a drawn pointer, and a director who moves it like a hand and leaves the waits for the app out of the film.

export type Theme = "light" | "dark";
export type Size = { width: number; height: number };

export type StageOptions = {
	theme: Theme;
	size: Size;
	scale?: number;
	/** Holds the browser's clock at this moment; without it the clock runs, which a countdown needs. */
	now?: Date;
	/** More of the browser's own preferences, set before the first page loads. */
	preferences?: Record<string, string>;
};

/** How much slower the pointer and the typing are recorded than the film shows them. */
const SLOW_MOTION = 3;

/** The page renders at 2x; the screencast still delivers frames at the viewport's size in CSS pixels. */
const SCALE = 2;

/**
 * The page's `Date.now()`, which the director slows down together with the pointer, so a countdown on screen still runs
 * at its real pace in the film. It only changes speed once `runClock` is called.
 */
const FILM_CLOCK_SCRIPT = `(() => {
	const real = Date.now.bind(Date);
	let from = real(), at = from, rate = 1;
	Date.now = () => Math.round(from + (real() - at) * rate);
	window.__filmClock = (speed, sync) => { const now = sync ? real() : Date.now(); at = real(); from = now; rate = speed; };
})()`;

export async function newStage(
	browser: Browser,
	{ theme, size, scale = SCALE, now, preferences = {} }: StageOptions,
): Promise<Page> {
	const context = await browser.newContext({
		storageState: STORAGE_STATE,
		viewport: size,
		deviceScaleFactor: scale,
		colorScheme: theme,
		// The glass design's sky drifts all the time; held still, the films stay small and the text sharp.
		reducedMotion: "reduce",
		timezoneId: "UTC",
	});
	if (now) await context.clock.setFixedTime(now);
	await context.addInitScript(
		(stored) => {
			if (sessionStorage.getItem("hero-started")) return;
			sessionStorage.setItem("hero-started", "1");
			localStorage.removeItem("kite-style");
			for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value);
		},
		{ "kite-theme": theme, "kite-inbox-design": "glass", "kite-all-mailboxes": "true", ...preferences },
	);
	const page = await context.newPage();
	// The demo install has no sending provider, so there would be an "Operational alerts" notice.
	await page.route("**/api/admin/alerts/active", (route) =>
		route.fulfill({ json: { enabled: false, alerts: [], signature: null } }),
	);
	return page;
}

/** A page ready to be filmed into `test-results/<name>`, and the director who moves the pointer on it. */
export async function openFilm(browser: Browser, name: string, options: StageOptions): Promise<Director> {
	const page = await newStage(browser, options);
	await page.addInitScript(OVERLAY_SCRIPT);
	if (!options.now) await page.addInitScript(FILM_CLOCK_SCRIPT);
	return new Director(page, new Screencast(page, `test-results/${name}`), options.size, !options.now);
}

/**
 * Keeps the fonts of the page's own style sheets loaded for as long as the page lives. A style sheet that arrives with a
 * lazy part of the app makes the browser load every font of the others again, and until then it draws all text in a
 * fallback font. The dev server lets nothing be cached, so a film would show that. Faces added by script are not dropped.
 */
async function keepFonts(page: Page) {
	await page.evaluate(async () => {
		const kept = ((window as unknown as { __keptFonts?: Set<string> }).__keptFonts ??= new Set());
		const faces = (rules: CSSRuleList): CSSFontFaceRule[] =>
			[...rules].flatMap((rule) => {
				if (rule instanceof CSSFontFaceRule) return [rule];
				return "cssRules" in rule ? faces(rule.cssRules as CSSRuleList) : [];
			});
		const sheets = [...document.styleSheets].filter(({ href }) => !href || new URL(href).origin === location.origin);
		const added = sheets
			.flatMap((sheet) => faces(sheet.cssRules))
			.filter(({ cssText, style }) => style.getPropertyValue("src").includes("url(") && !kept.has(cssText))
			.map(({ cssText, style, parentStyleSheet }) => {
				kept.add(cssText);
				const value = (name: string, initial: string) => style.getPropertyValue(name) || initial;
				const base = parentStyleSheet?.href ?? document.baseURI;
				const src = value("src", "").replace(/url\("?([^")]+)"?\)/g, (_, url) => `url("${new URL(url, base).href}")`);
				const face = new FontFace(value("font-family", "").replace(/^["']|["']$/g, ""), src, {
					style: value("font-style", "normal"),
					weight: value("font-weight", "400"),
					stretch: value("font-stretch", "normal"),
					unicodeRange: value("unicode-range", "U+0-10FFFF"),
					ascentOverride: value("ascent-override", "normal"),
					descentOverride: value("descent-override", "normal"),
					lineGapOverride: value("line-gap-override", "normal"),
				});
				return face.load();
			});
		for (const face of await Promise.all(added)) document.fonts.add(face);
	});
}

/** Waits until the page and the frames in it have their fonts: a style sheet that arrives late loads them again. */
async function fontsReady(page: Page) {
	await keepFonts(page);
	for (const frame of page.frames()) {
		await expect
			.poll(() => frame.evaluate(() => document.fonts.ready.then(() => document.fonts.status)).catch(() => "gone"))
			.not.toBe("loading");
	}
}

/** Waits until the page shows its data, with the startup splash gone. */
export async function settled(page: Page) {
	await expect(page.locator("[data-loading-overlay]")).toHaveCSS("opacity", "0", { timeout: 120_000 });
	await expect(page.getByRole("progressbar", { name: "Loading page" })).toHaveCount(0, { timeout: 120_000 });
	// Now and then Playwright no longer calls the page idle once an open email was replaced by the next. Each scene also
	// waits by name for what it shows, so giving up here only costs time off camera.
	await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
	await fontsReady(page);
}

export type Email = { subject: string; words: RegExp };

/** Waits until the reader shows this email: its heading, its whole body and the fonts of both. */
export async function emailShown(page: Page, { subject, words }: Email) {
	const heading = page.getByRole("main").getByRole("heading", { level: 1, name: subject, exact: true });
	await expect(heading.first()).toBeVisible();
	const frame = page.getByTitle("Message body").last();
	await expect(frame.contentFrame().getByText(words).first()).toBeVisible();
	// The frame sizes itself to its document a moment after it renders.
	await expect
		.poll(() =>
			frame.evaluate((element: HTMLIFrameElement) => {
				const root = element.contentDocument?.documentElement;
				return !!root && root.scrollHeight > 0 && element.contentWindow!.innerHeight >= root.scrollHeight;
			}),
		)
		.toBe(true);
	await settled(page);
}

export function mailRow(page: Page, subject: string) {
	return page.locator("[data-message-row]").filter({ hasText: subject }).first();
}

/** Moves a drawn pointer like a hand would: eased, never in a straight robotic line, and records it all. */
export class Director {
	private x: number;
	private y: number;

	constructor(
		readonly page: Page,
		readonly film: Screencast,
		readonly size: Size,
		/** The page's clock runs, at the film's pace. */
		private readonly clockRuns = false,
	) {
		this.x = size.width * 0.62;
		this.y = size.height * 0.55;
	}

	/** Shows the pointer where the next glide starts. */
	parkPointer() {
		return this.page.mouse.move(this.x, this.y);
	}

	pause(ms: number) {
		return this.page.waitForTimeout(ms);
	}

	async caption(text: string | null, place: "top" | "bottom" | "start" = "bottom") {
		this.film.mark(text ?? "(no caption)");
		await this.skip(() =>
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
	glideTo(x: number, y: number, ms = 600): Promise<void> {
		return this.slowed(() => this.glideFor(x, y, ms * SLOW_MOTION));
	}

	/** Changes how fast the page's clock runs; `sync` first sets it to the real time, which the server goes by. */
	async runClock(speed: number, sync = false) {
		if (!this.clockRuns) return;
		await this.page.evaluate(
			([rate, reset]) =>
				(window as unknown as { __filmClock: (rate: number, sync: boolean) => void }).__filmClock(rate, reset),
			[speed, sync] as const,
		);
	}

	private async slowed(work: () => Promise<void>) {
		await this.skip(() => this.runClock(1 / SLOW_MOTION));
		await this.film.slowed(SLOW_MOTION, work);
		await this.skip(() => this.runClock(1));
	}

	private async glideFor(x: number, y: number, ms: number) {
		const [fromX, fromY] = [this.x, this.y];
		const bend = Math.min(50, Math.hypot(x - fromX, y - fromY) * 0.1);
		const started = Date.now();
		for (let t = 0; t < 1;) {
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
		for (let shown = 0; shown < text.length;) {
			shown = Math.min(text.length, Math.ceil(((Date.now() - started) / 1000) * charsPerSecond));
			await field.fill(text.slice(0, shown));
			await this.page.waitForTimeout(16);
		}
	}

	/** Types into whatever has the focus, key by key, as a list's search or an editor takes it. */
	typeKeys(text: string, charsPerSecond = 26): Promise<void> {
		const delay = (SLOW_MOTION * 1000) / charsPerSecond;
		return this.slowed(() => this.page.keyboard.type(text, { delay }));
	}

	async glide(target: Locator, ms?: number, offset = { x: 0.5, y: 0.5 }) {
		// Finding the target takes a few round trips while nothing moves on screen; they are left out.
		const box = await this.skip(async () => {
			await target.scrollIntoViewIfNeeded();
			return target.boundingBox();
		});
		if (!box) throw new Error("Cannot move the pointer to an element that is not visible");
		await this.glideTo(box.x + box.width * offset.x, box.y + box.height * offset.y, ms);
	}

	/** Moves to `target` and presses the button down on it; `mouse.up` is the click. */
	async aim(target: Locator, ms?: number) {
		await this.glide(target, ms);
		await this.pause(120);
		await this.page.mouse.down();
		await this.pause(70);
	}

	/** Clicks; `shown` waits off camera for what the click brings, so no half-loaded frame is in the film. */
	async click(target: Locator, ms?: number, shown?: () => Promise<unknown>) {
		await this.aim(target, ms);
		if (!shown) return this.page.mouse.up();
		await this.offCamera(async () => {
			await this.page.mouse.up();
			await shown();
		});
	}

	/** Runs `open` (the click or key that opens it) and films the email only once all of it is there. */
	async openEmail(open: () => Promise<unknown>, email: Email, holdMs: number, also?: () => Promise<unknown>) {
		await this.offCamera(async () => {
			await open();
			await emailShown(this.page, email);
			await also?.();
			await this.refreshCounts();
		});
		await this.film.still(email.subject, holdMs);
	}

	/**
	 * Has the app ask the server for its unread counts again. Reading an email moves the counts on screen but not the
	 * app's cache of them, so the next view (another tab, the calendar) would show the number from before.
	 */
	private async refreshCounts() {
		const answered = this.page.waitForResponse((response) => response.url().includes("/api/messages/counts"));
		await this.page.evaluate(() => window.dispatchEvent(new CustomEvent("kite:message-counts-changed")));
		await answered;
	}

	/** Leaves `work` out of the film: it jumps from just before to just after. */
	private async skip<T>(work: () => Promise<T>): Promise<T> {
		this.film.cut();
		try {
			return await work();
		} finally {
			this.film.resume();
		}
	}

	/** Waits for the app off camera, until it has painted what it waited for; the page's clock nearly stands still meanwhile. */
	offCamera<T>(work: () => Promise<T>): Promise<T> {
		return this.skip(async () => {
			const result = await work();
			// Nearly, because the app's countdown ends for good when it finds the clock where it was.
			await this.runClock(0.01);
			await this.film.quiet();
			await this.runClock(1);
			return result;
		});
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
