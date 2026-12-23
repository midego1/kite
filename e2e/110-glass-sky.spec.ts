import { expect, test, type Page } from "@playwright/test";
import { openMessage } from "./support/helpers";
import { widenGlassRail } from "./support/nav";
import { chooseOption } from "./support/select";

// The glass design's sky and sheets: pixel clouds and the pixel kite on a canvas behind sheets of glass, on the
// signed-in pages and the sign-in page, night or light with the theme, still under reduced motion, in a hidden tab and on
// phones, and absent from the classic design.

const html = (page: Page) => page.locator("html");
const sky = (page: Page) => page.locator(".glass-sky");
const sheets = (page: Page, depth: string) => page.locator(`[data-glass-sheet="${depth}"]`);

/** Running animations of the design's own, and any other that never ends (decoration, unlike a short transition). */
const decoration = (page: Page) =>
	page.evaluate(() =>
		document
			.getAnimations()
			.filter((animation) => animation.playState === "running")
			.map((animation) => ({
				name: (animation as CSSAnimation).animationName ?? "transition",
				endless: animation.effect?.getTiming().iterations === Infinity,
			}))
			.filter(({ name, endless }) => endless || name.startsWith("glass-"))
			.map(({ name }) => name),
	);

/** The animations that are moving something right now, by name. */
const running = (page: Page) =>
	page.evaluate(() =>
		document
			.getAnimations()
			.filter((animation) => animation.playState === "running")
			.map((animation) => (animation as CSSAnimation).animationName ?? "transition"),
	);

const canvas = (page: Page) => page.locator(".glass-sky canvas.pixel-sky");

/** What the sky's canvas shows right now. */
const frame = (page: Page) => canvas(page).evaluate((element: HTMLCanvasElement) => element.toDataURL());

/** The sky is drawn and redrawn: a later frame differs from an earlier one. */
async function expectDrifting(page: Page) {
	const first = await frame(page);
	await expect.poll(() => frame(page)).not.toBe(first);
}

/** One frame, drawn and left alone for longer than the drift takes to move a cell. */
async function expectStill(page: Page) {
	await expect.poll(() => painted(page)).toBeGreaterThan(0);
	const first = await frame(page);
	await page.waitForTimeout(1500);
	expect(await frame(page)).toBe(first);
}

/** How many cells of the canvas hold something. */
const painted = (page: Page) =>
	canvas(page).evaluate((element: HTMLCanvasElement) => {
		const { data } = element.getContext("2d")!.getImageData(0, 0, element.width, element.height);
		let cells = 0;
		for (let i = 3; i < data.length; i += 4) if (data[i]) cells++;
		return cells;
	});

function watchErrors(page: Page): string[] {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => {
		if (message.type() === "error") errors.push(message.text());
	});
	return errors;
}

async function openInbox(page: Page, query = "?inbox=glass") {
	await page.goto(`/inbox${query}`);
	await expect(page.getByRole("button", { name: "Compose new email", exact: true })).toBeVisible({ timeout: 15_000 });
}

/** A custom property of the design as it applies to the page. */
const token = (page: Page, name: string) =>
	page.evaluate((property) => getComputedStyle(document.documentElement).getPropertyValue(property).trim(), name);

test("the sky drifts behind sheets of glass, at night by default, without console errors", async ({ page }) => {
	const errors = watchErrors(page);
	await openInbox(page);
	await expect(sky(page)).toHaveAttribute("aria-hidden", "true");
	await expect(sky(page)).toHaveAttribute("data-motion", "on");
	await expect(sky(page)).toHaveCSS("pointer-events", "none");
	await expect(html(page)).toHaveClass(/\bdark\b/);
	expect(await token(page, "--sky-1")).toBe("#060919");
	// The sky is on the page itself too, so a hard load never shows white while the sky's chunk is on its way.
	await expect(html(page)).toHaveCSS("background-image", /linear-gradient/);
	await expect(page.locator("body")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
	// The rail is smoked, the list frosted, and the reader with nothing open is clear glass.
	await expect(sheets(page, "far").filter({ has: page.getByRole("navigation") })).toHaveCount(1);
	await expect(sheets(page, "clear")).toHaveCount(1);
	await expect(sheets(page, "near")).toHaveCount(0);
	await expectDrifting(page);
	// Only the canvas moves: an endless CSS animation behind the sheets would redraw every blur on every frame.
	await expect.poll(() => decoration(page)).toEqual([]);
	// One pixel of the canvas per 5px cell, scaled up with hard edges.
	await expect(canvas(page)).toHaveCSS("image-rendering", "pixelated");
	await expect(canvas(page)).toHaveCSS("position", "absolute");
	expect(await canvas(page).evaluate((element: HTMLCanvasElement) => [element.width, element.clientWidth])).toEqual([
		280, 1400,
	]);
	// Mirrored with the interface.
	const mirror = page.locator(".glass-sky-mirror");
	await expect(mirror).toHaveCSS("scale", "none");
	await page.evaluate(() => document.documentElement.setAttribute("dir", "rtl"));
	await expect(mirror).toHaveCSS("scale", "-1 1");
	await page.evaluate(() => document.documentElement.setAttribute("dir", "ltr"));

	// One gap around the shell and between the sheets.
	const boxes = await page.evaluate(() =>
		[...document.querySelectorAll("aside[data-glass-sheet], section[data-glass-sheet]")].map((element) => {
			const { left, right, top } = element.getBoundingClientRect();
			return { left: Math.round(left), right: Math.round(right), top: Math.round(top) };
		}),
	);
	expect(boxes).toHaveLength(3);
	const [rail, list, reader] = boxes.sort((a, b) => a.left - b.left);
	expect([rail!.left, rail!.top]).toEqual([12, 12]);
	expect(Math.abs(list!.left - rail!.right - 12)).toBeLessThanOrEqual(1);
	expect(Math.abs(reader!.left - list!.right - 12)).toBeLessThanOrEqual(1);
	expect(Math.round(1400 - reader!.right)).toBe(12);

	await openMessage(page, "Cannot access workspace");
	await expect(sheets(page, "near")).toHaveCount(1);
	expect(errors).toEqual([]);
});

test("no cloud lies behind the rail, however wide it was made", async ({ page }) => {
	await widenGlassRail(page);
	await page.addInitScript(() => localStorage.setItem("kite-column-width:sidebar", "480"));
	await openInbox(page);
	const rail = sheets(page, "far").filter({ has: page.getByRole("navigation") });
	await expect.poll(async () => Math.round((await rail.boundingBox())!.width)).toBe(480);
	/** The first column of the canvas that holds anything, in CSS pixels. */
	const firstPainted = () =>
		canvas(page).evaluate((element: HTMLCanvasElement) => {
			const { data } = element.getContext("2d")!.getImageData(0, 0, element.width, element.height);
			let first = element.width;
			for (let i = 3; i < data.length; i += 4) if (data[i]) first = Math.min(first, ((i - 3) / 4) % element.width);
			return first * (element.clientWidth / element.width);
		});
	await expect.poll(firstPainted).toBeGreaterThanOrEqual(492);
});

test("a light theme gets the light glass, and changing the theme changes the sheets", async ({ page }) => {
	const errors = watchErrors(page);
	await page.addInitScript(() => localStorage.setItem("kite-theme", "light"));
	await openInbox(page);
	await expect(html(page)).toHaveClass(/\blight\b/);
	expect(await token(page, "--sky-1")).toBe("#141c52");
	const ink = await token(page, "--ink");
	await page.evaluate(() => document.documentElement.classList.replace("light", "dark"));
	expect(await token(page, "--ink")).not.toBe(ink);
	expect(errors).toEqual([]);
});

test("on a sheet the faint greys of text and borders take the design's ink, and fills keep their colour", async ({
	page,
}) => {
	await openInbox(page);
	await openMessage(page, "Cannot access workspace");
	await expect(sheets(page, "near")).toHaveCount(1);
	const read = await page.evaluate(() => {
		const probe = (parent: Element) => {
			const element = document.createElement("div");
			element.className = "border border-neutral-300 bg-neutral-300 text-neutral-500";
			parent.appendChild(element);
			const { color, backgroundColor, borderTopColor } = getComputedStyle(element);
			element.remove();
			return { color, backgroundColor, borderTopColor };
		};
		return { sheet: probe(document.querySelector('[data-glass-sheet="near"]')!), page: probe(document.body) };
	});
	expect(read.sheet.color).not.toBe(read.page.color);
	expect(read.sheet.borderTopColor).not.toBe(read.page.borderTopColor);
	expect(read.sheet.backgroundColor).toBe(read.page.backgroundColor);
});

test("with reduced motion the sky and the sheets hold still, and progress indicators keep moving", async ({ page }) => {
	const errors = watchErrors(page);
	await page.emulateMedia({ reducedMotion: "reduce" });
	await openInbox(page);
	await expect(sky(page)).toHaveAttribute("data-motion", "off");
	await expect(sky(page)).toHaveAttribute("aria-hidden", "true");
	await expectStill(page);
	await expect.poll(() => decoration(page)).toEqual([]);
	await openMessage(page, "Cannot access workspace");
	await expect.poll(() => decoration(page)).toEqual([]);
	await page.evaluate(() => {
		const spinner = document.createElement("div");
		spinner.className = "animate-spin";
		document.querySelector("[data-glass-sheet]")!.appendChild(spinner);
	});
	await expect.poll(() => running(page)).toContain("spin");
	expect(errors).toEqual([]);
});

test("the sky holds still in a hidden tab and moves again when it is back", async ({ page }) => {
	await openInbox(page);
	await expectDrifting(page);
	const setHidden = (hidden: boolean) =>
		page.evaluate(
			(value) => {
				Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
				document.dispatchEvent(new Event("visibilitychange"));
			},
			hidden ? "hidden" : "visible",
		);
	await setHidden(true);
	await expect(sky(page)).toHaveAttribute("data-paused", "");
	await expectStill(page);
	// Nothing else on the page keeps moving either: any repaint would redraw every sheet's blur.
	await expect.poll(() => running(page)).toEqual([]);
	await setHidden(false);
	await expect(sky(page)).not.toHaveAttribute("data-paused", "");
	await expectDrifting(page);
});

test("the sky holds still while something scrolls and drifts again after a quiet moment", async ({ page }) => {
	await openInbox(page);
	await expectDrifting(page);
	for (const type of ["wheel", "touchmove", "scroll"]) {
		// A scroll inside a pane does not bubble to the window, which is why it is listened for on the way down.
		await page.evaluate((name) => document.querySelector("main")!.dispatchEvent(new Event(name)), type);
		await expect(sky(page), type).toHaveAttribute("data-paused", "");
		await expect(sky(page), type).not.toHaveAttribute("data-paused", "");
		await expectDrifting(page);
	}
});

test("Settings is glass too, and can hold the sky still", async ({ page }) => {
	await openInbox(page);
	await expect(sky(page)).toHaveCount(1);

	// A navigation inside the app, away from the mail views and back: the design stays, the list's own part does not.
	await page.getByRole("link", { name: "Settings", exact: true }).click();
	await expect(page).toHaveURL(/\/settings/);
	await expect(html(page)).not.toHaveAttribute("data-inbox", /.*/);
	await expect(html(page)).toHaveAttribute("data-design", "glass");
	await expect(html(page)).toHaveCSS("background-image", /linear-gradient/);
	await expect(sky(page)).toHaveCount(1);
	await expect(sheets(page, "far")).toHaveCount(1);

	await page.goto("/settings/appearance");
	const setting = page.getByRole("combobox", { name: "Animate the sky" });
	await chooseOption(setting, "off");
	await openInbox(page, "");
	await expect(sky(page)).toHaveAttribute("data-motion", "off");
	await expectStill(page);

	await page.getByRole("link", { name: /^Sent/ }).first().click();
	await expect(page).toHaveURL(/\/sent/);
	await expect(html(page)).toHaveAttribute("data-inbox", "glass");
});

test("on a phone the sky is still unless asked for, and one sheet holds the list", async ({ browser, baseURL }) => {
	const context = await browser.newContext({
		baseURL,
		storageState: test.info().project.use.storageState,
		viewport: { width: 390, height: 844 },
		isMobile: true,
		hasTouch: true,
	});
	const page = await context.newPage();
	const errors = watchErrors(page);
	await page.goto("/inbox?inbox=glass");
	await expect(sky(page)).toHaveAttribute("data-motion", "off", { timeout: 15_000 });
	// The phone's header and its one page sheet.
	await expect(sheets(page, "middle")).toHaveCount(2);
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
	await page.evaluate(() => localStorage.setItem("kite-sky-motion", "on"));
	await page.reload();
	await expect(sky(page)).toHaveAttribute("data-motion", "on", { timeout: 15_000 });
	expect(errors).toEqual([]);
	await context.close();
});

test("the sign-in page flies the same sky behind its card, which it never moves", async ({ browser, baseURL }) => {
	const context = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
	const page = await context.newPage();
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	await page.goto("/login");
	const button = page.getByRole("button", { name: "Sign in", exact: true });
	await expect(button).toBeEnabled({ timeout: 15_000 });
	await expect(sky(page)).toHaveAttribute("aria-hidden", "true");
	await expect(sky(page)).toHaveCSS("pointer-events", "none");
	await expectDrifting(page);
	await expect(page.locator('img[src="/kite-pixel.svg"]')).toBeVisible();
	// The sky is out of the layout: the card stands where it does without it.
	const place = () => button.boundingBox();
	const withSky = await place();
	await sky(page).evaluate((element) => element.remove());
	expect(await place()).toEqual(withSky);

	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.reload();
	await expect(sky(page)).toHaveAttribute("data-motion", "off", { timeout: 15_000 });
	await expectStill(page);
	expect(errors).toEqual([]);
	await context.close();
});

test("the classic design has no sky, no sheets and no sky setting", async ({ page }) => {
	await openInbox(page, "?inbox=classic");
	await expect(html(page)).toHaveCSS("background-image", "none");
	await expect(sky(page)).toHaveCount(0);
	await expect(page.locator("[data-glass-sheet]")).toHaveCount(0);
	await page.goto("/settings/appearance");
	await expect(page.getByRole("combobox", { name: "Theme" })).toBeVisible();
	await expect(page.getByRole("combobox", { name: "Animate the sky" })).toHaveCount(0);
});
