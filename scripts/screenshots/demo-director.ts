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
	return new Director(page, new Screencast(page, `test-results/${name}`), options.size);
}

/** Waits until the page shows its data, with the startup splash gone. */
export async function settled(page: Page) {
	await expect(page.locator("[data-loading-overlay]")).toHaveCSS("opacity", "0", { timeout: 120_000 });
	await expect(page.getByRole("progressbar", { name: "Loading page" })).toHaveCount(0, { timeout: 120_000 });
	await page.waitForLoadState("networkidle");
	await page.evaluate(() => document.fonts.ready);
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
	glideTo(x: number, y: number, ms = 600): Promise<void> {
		return this.film.slowed(SLOW_MOTION, () => this.glideFor(x, y, ms * SLOW_MOTION));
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
		return this.film.slowed(SLOW_MOTION, () => this.page.keyboard.type(text, { delay }));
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
