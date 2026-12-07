import { expect, test, type Page } from "@playwright/test";
import { openMessage } from "./support/helpers";
import { chooseOption } from "./support/select";

// The glass design's sky and sheets: on the mail views only, light, still under reduced motion, in a hidden tab and
// on phones, and absent from the classic design.

const html = (page: Page) => page.locator("html");
const sky = (page: Page) => page.locator(".glass-sky");
const sheets = (page: Page, depth: string) => page.locator(`[data-glass-sheet="${depth}"]`);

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

test.beforeEach(async ({ page }) => {
	// A saved dark theme, which the glass mail views must not take until the design has a night variant.
	await page.addInitScript(() => {
		if (!sessionStorage.getItem("theme-set")) localStorage.setItem("kite-theme", "dark");
		sessionStorage.setItem("theme-set", "1");
	});
});

test("the sky drifts behind sheets of glass, light, without console errors", async ({ page }) => {
	const errors = watchErrors(page);
	await openInbox(page);
	await expect(sky(page)).toHaveAttribute("aria-hidden", "true");
	await expect(sky(page)).toHaveAttribute("data-motion", "on");
	await expect(sky(page)).toHaveCSS("pointer-events", "none");
	await expect(html(page)).toHaveClass(/\blight\b/);
	await expect(html(page)).not.toHaveClass(/\bdark\b/);
	// Rail and list are frosted, the reader beside them bright.
	await expect(sheets(page, "middle").filter({ has: page.getByRole("navigation") })).not.toHaveCount(0);
	await expect(sheets(page, "near")).toHaveCount(1);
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

test("with reduced motion nothing on the page animates", async ({ page }) => {
	const errors = watchErrors(page);
	await page.emulateMedia({ reducedMotion: "reduce" });
	await openInbox(page);
	await expect(sky(page)).toHaveAttribute("data-motion", "off");
	await expect(sky(page)).toHaveAttribute("aria-hidden", "true");
	expect(await running(page)).toEqual([]);
	await openMessage(page, "Cannot access workspace");
	expect(await running(page)).toEqual([]);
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

test("only the mail views are glass, and Settings can hold the sky still", async ({ page }) => {
	await openInbox(page);
	await expect(sky(page)).toHaveCount(1);

	// A navigation inside the app, away from the mail views and back.
	await page.getByRole("link", { name: "Settings", exact: true }).click();
	await expect(page).toHaveURL(/\/settings/);
	await expect(html(page)).not.toHaveAttribute("data-inbox", /.*/);
	await expect(html(page)).toHaveClass(/\bdark\b/);
	await expect(sky(page)).toHaveCount(0);
	await expect(page.locator("[data-glass-sheet]")).toHaveCount(0);

	await page.goto("/settings/appearance");
	const setting = page.getByRole("combobox", { name: "Animate the sky" });
	await chooseOption(setting, "off");
	await openInbox(page, "");
	await expect(sky(page)).toHaveAttribute("data-motion", "off");
	expect((await running(page)).filter((name) => name.startsWith("glass-"))).toEqual([]);

	await page.getByRole("link", { name: /^Sent/ }).first().click();
	await expect(page).toHaveURL(/\/sent/);
	await expect(html(page)).toHaveAttribute("data-inbox", "glass");
	await expect(html(page)).toHaveClass(/\blight\b/);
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
	await expect(html(page)).toHaveClass(/\bdark\b/);
	await expect(sky(page)).toHaveCount(0);
	await expect(page.locator("[data-glass-sheet]")).toHaveCount(0);
	await page.goto("/settings/appearance");
	await expect(page.getByRole("combobox", { name: "Theme" })).toBeVisible();
	await expect(page.getByRole("combobox", { name: "Animate the sky" })).toHaveCount(0);
});
