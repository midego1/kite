import { expect, test, type Page } from "@playwright/test";
import { RESIZE_OBSERVER_NOTICE } from "./support/resize-observer-notice";

// The dev server covers the page with an overlay for every script error. The browser's harmless ResizeObserver notice
// is kept from it (support/resize-observer-notice.ts) in every page a spec can open; a real error still raises it.

const overlay = (page: Page) => page.getByRole("dialog", { name: /^Unhandled/ });

async function openAbout(page: Page) {
	await page.goto("/settings/about");
	await expect(page.getByRole("heading", { level: 1, name: "Help & about" })).toBeVisible({ timeout: 60_000 });
}

/** Makes the browser raise the notice itself, and answers how often the observer had to come back for the rest. */
const provokeNotice = (page: Page) =>
	page.evaluate(async () => {
		const box = document.createElement("div");
		document.body.appendChild(box);
		let calls = 0;
		const observer = new ResizeObserver(() => {
			calls += 1;
			if (calls <= 5) box.style.height = `${calls * 10}px`;
		});
		observer.observe(box);
		for (let frame = 0; frame < 20; frame += 1) await new Promise(requestAnimationFrame);
		observer.disconnect();
		box.remove();
		return calls;
	});

const PAGES = {
	"the page of a test": async (page: Page) => page,
	"a page in a context of its own": async (page: Page) => {
		const context = await page
			.context()
			.browser()!
			.newContext({ storageState: await page.context().storageState() });
		return context.newPage();
	},
	"a page opened on the browser": async (page: Page) =>
		page
			.context()
			.browser()!
			.newPage({ storageState: await page.context().storageState() }),
};

for (const [name, open] of Object.entries(PAGES)) {
	test(`${name}: the ResizeObserver notice raises no overlay, a thrown error does`, async ({ page: own }) => {
		const page = await open(own);
		await openAbout(page);
		expect(await provokeNotice(page)).toBeGreaterThan(1);
		await expect(overlay(page)).toHaveCount(0);

		await page.evaluate(() => {
			setTimeout(() => {
				throw new Error("a real error");
			});
		});
		await expect(overlay(page)).toBeVisible();
		await expect(overlay(page)).toContainText("a real error");
		if (page !== own) await page.close();
	});
}

test("a rejection, and an error that only quotes the notice, raise the overlay", async ({ page }) => {
	await openAbout(page);
	await page.evaluate(() => {
		void Promise.reject(new Error("a real rejection"));
	});
	await expect(overlay(page)).toContainText("a real rejection");

	await openAbout(page);
	await expect(overlay(page)).toHaveCount(0);
	await page.evaluate((notice) => {
		setTimeout(() => {
			throw new Error(notice);
		});
	}, RESIZE_OBSERVER_NOTICE);
	await expect(overlay(page)).toContainText(RESIZE_OBSERVER_NOTICE);
});
