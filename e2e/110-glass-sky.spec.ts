import { expect, test, type Page } from "@playwright/test";
import { openMessage } from "./support/helpers";
import { chooseOption } from "./support/select";

// The glass design's sky and sheets: on the mail views only, night or light with the theme, still under reduced
// motion, in a hidden tab and on phones, and absent from the classic design.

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
	await expect.poll(() => running(page)).toContain("glass-drift-a");
	expect(await running(page)).toEqual(expect.arrayContaining(["glass-sway", "glass-tilt", "glass-drift-c"]));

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

test("a light theme gets the light glass, and changing the theme changes the sheets", async ({ page }) => {
	const errors = watchErrors(page);
	await page.addInitScript(() => localStorage.setItem("kite-theme", "light"));
	await openInbox(page);
	await expect(html(page)).toHaveClass(/\blight\b/);
	expect(await token(page, "--sky-1")).toBe("#141c52");
	// The pale track of a toggle that is off gets an edge, or it is lost against the glass.
	const toggle = page.getByRole("switch", { name: "Kite classic" });
	await expect(toggle).toHaveAttribute("aria-checked", "false");
	await expect(toggle.locator("[data-switch-track]")).toHaveCSS("outline-style", "solid");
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
	await expect.poll(() => running(page)).toContain("glass-drift-a");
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
	// Nothing else on the page keeps moving either: any repaint would redraw every sheet's blur.
	await expect.poll(() => running(page)).toEqual([]);
	await setHidden(false);
	await expect(sky(page)).not.toHaveAttribute("data-paused", "");
	await expect.poll(() => running(page)).toContain("glass-drift-a");
});

test("the sky holds still while something scrolls and drifts again after a quiet moment", async ({ page }) => {
	await openInbox(page);
	await expect.poll(() => running(page)).toContain("glass-drift-a");
	for (const type of ["wheel", "touchmove", "scroll"]) {
		// A scroll inside a pane does not bubble to the window, which is why it is listened for on the way down.
		await page.evaluate((name) => document.querySelector("main")!.dispatchEvent(new Event(name)), type);
		await expect(sky(page), type).toHaveAttribute("data-paused", "");
		await expect(sky(page), type).not.toHaveAttribute("data-paused", "");
		await expect.poll(() => running(page)).toContain("glass-drift-a");
	}
});

test("only the mail views are glass, and Settings can hold the sky still", async ({ page }) => {
	await openInbox(page);
	await expect(sky(page)).toHaveCount(1);

	// A navigation inside the app, away from the mail views and back.
	await page.getByRole("link", { name: "Settings", exact: true }).click();
	await expect(page).toHaveURL(/\/settings/);
	await expect(html(page)).not.toHaveAttribute("data-inbox", /.*/);
	await expect(html(page)).toHaveCSS("background-image", "none");
	await expect(sky(page)).toHaveCount(0);
	await expect(page.locator("[data-glass-sheet]")).toHaveCount(0);

	await page.goto("/settings/appearance");
	const setting = page.getByRole("combobox", { name: "Animate the sky" });
	await chooseOption(setting, "off");
	await openInbox(page, "");
	await expect(sky(page)).toHaveAttribute("data-motion", "off");
	// The list's loading placeholder pulses until the mail is in.
	await expect(page.locator("[data-glass-skeleton]")).toHaveCount(0);
	await expect.poll(async () => (await running(page)).filter((name) => name.startsWith("glass-"))).toEqual([]);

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

test("the classic design has no sky, no sheets and no sky setting", async ({ page }) => {
	await openInbox(page, "?inbox=classic");
	await expect(html(page)).toHaveCSS("background-image", "none");
	await expect(sky(page)).toHaveCount(0);
	await expect(page.locator("[data-glass-sheet]")).toHaveCount(0);
	await page.goto("/settings/appearance");
	await expect(page.getByRole("combobox", { name: "Theme" })).toBeVisible();
	await expect(page.getByRole("combobox", { name: "Animate the sky" })).toHaveCount(0);
});
