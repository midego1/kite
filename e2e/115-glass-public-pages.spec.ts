import { expect, test, type Locator, type Page } from "@playwright/test";
import { BASE_URL, STORAGE_STATE } from "./support/constants";
import { createFolder, createLink, driveAccount, uploadFile } from "./support/drive";
import { apiContext } from "./support/helpers";

// The pages a visitor without an account sees are drawn on the glass design's sky, whatever the inbox design.

/** The blur of the sheet's surface, which sits on its ::before layer. */
const blurOf = (sheet: Locator) => sheet.evaluate((element) => getComputedStyle(element, "::before").backdropFilter);

/** Where the still sky's kite starts, in CSS pixels, or -1: only the kite, its tail and its bows are painted opaque. */
const kiteStart = (page: Page) =>
	page.locator(".glass-sky canvas.pixel-sky").evaluate((element: HTMLCanvasElement) => {
		const { data } = element.getContext("2d")!.getImageData(0, 0, element.width, element.height);
		let first = element.width;
		for (let i = 3; i < data.length; i += 4) if (data[i] === 255) first = Math.min(first, (i >> 2) % element.width);
		const box = element.getBoundingClientRect();
		return first === element.width ? -1 : box.left + (first * box.width) / element.width;
	});

const fitsWidth = (page: Page) =>
	page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test("a missing page is a sheet of glass, fits a narrow phone and drops the blur when asked", async ({ browser }) => {
	const visitor = await browser.newContext({
		baseURL: BASE_URL,
		storageState: { cookies: [], origins: [] },
		viewport: { width: 320, height: 640 },
	});
	try {
		const page = await visitor.newPage();
		expect((await page.goto("/no-such-page"))?.status()).toBe(404);
		const sheet = page.locator("[data-glass-scope] [data-glass-sheet]");
		await expect(sheet.getByRole("heading", { name: "Page not found" })).toBeVisible();
		await expect(sheet.getByRole("link", { name: "Go to inbox" })).toHaveAttribute("href", "/inbox");
		await expect(page.locator(".glass-sky")).toBeAttached();
		expect(await blurOf(sheet)).toContain("blur");
		expect(await fitsWidth(page)).toBe(true);

		const cdp = await visitor.newCDPSession(page);
		await cdp.send("Emulation.setEmulatedMedia", {
			features: [{ name: "prefers-reduced-transparency", value: "reduce" }],
		});
		await expect.poll(() => blurOf(sheet)).toBe("none");
	} finally {
		await visitor.close();
	}
});

test("a public page has no rail, so its pixel clouds reach the start edge", async ({ browser }) => {
	const visitor = await browser.newContext({ baseURL: BASE_URL, storageState: { cookies: [], origins: [] } });
	try {
		const page = await visitor.newPage();
		await page.goto("/no-such-page");
		const canvas = page.locator(".glass-sky canvas.pixel-sky");
		await expect(canvas).toBeAttached();
		// Behind the app's rail nothing is painted in the first 270px; here cloud is.
		await expect
			.poll(() =>
				canvas.evaluate((element: HTMLCanvasElement) => {
					const { data } = element.getContext("2d")!.getImageData(0, 0, 40, element.height);
					return data.some((value, index) => index % 4 === 3 && value > 0);
				}),
			)
			.toBe(true);
	} finally {
		await visitor.close();
	}
});

test("a shared folder is listed on glass, and the password field has an outline", async ({ browser }) => {
	test.setTimeout(120_000);
	const admin = await apiContext(STORAGE_STATE);
	const owner = await driveAccount(admin, "drvglass");
	const visitor = await browser.newContext({
		baseURL: BASE_URL,
		storageState: { cookies: [], origins: [] },
		viewport: { width: 390, height: 844 },
	});
	try {
		const shared = await createFolder(owner.api, "Handover");
		await uploadFile(owner.api, "notes.txt", "Notes", { parentId: shared.id });
		const { token } = await createLink(owner.api, shared.id, { password: "open sesame" });

		const page = await visitor.newPage();
		await page.goto(`/d/${token}`);
		const sheet = page.getByRole("main");
		await expect(sheet).toHaveAttribute("data-glass-sheet", "near");
		const field = page.getByLabel("Password");
		const outline = await field.evaluate((element) => {
			const style = getComputedStyle(element);
			return {
				width: style.borderTopWidth,
				color: style.borderTopColor,
				sheet: style.getPropertyValue("--hair-strong"),
			};
		});
		expect(outline.width).toBe("1px");
		expect(outline.sheet.trim()).not.toBe("");
		await field.fill("open sesame");
		await page.getByRole("button", { name: "Open" }).click();

		await expect(page.getByRole("list", { name: "Handover" }).getByRole("listitem")).toHaveText([/notes\.txt/]);
		await expect(page.getByRole("link", { name: "Download notes.txt" })).toBeVisible();
		expect(await fitsWidth(page)).toBe(true);
	} finally {
		await visitor.close();
		await owner.api.dispose();
		await admin.dispose();
	}
});

test("a booking page keeps its brand in place while it loads, and the time zone field has one outline", async ({
	browser,
}) => {
	test.setTimeout(120_000);
	const admin = await apiContext(STORAGE_STATE);
	const host = await driveAccount(admin, "bkglass");
	const visitor = await browser.newContext({
		baseURL: BASE_URL,
		storageState: { cookies: [], origins: [] },
		viewport: { width: 390, height: 844 },
	});
	try {
		const { username } = (await (await host.api.get("/api/booking")).json()) as { username: string };
		const created = await host.api.post("/api/booking", {
			data: {
				name: "Short call",
				slug: "short-call",
				durationMinutes: 30,
				weekdays: [0, 1, 2, 3, 4, 5, 6],
				timeRanges: [{ startTime: "09:00", endTime: "17:00" }],
				timeZone: "UTC",
				enabled: true,
			},
		});
		expect(created.status(), await created.text()).toBe(200);

		const page = await visitor.newPage();
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		await page.route(/\/api\/public\/booking\?/, async (route) => {
			await held;
			await route.continue();
		});
		await page.goto(`/c/${username}`);
		const brand = page.getByRole("main").getByRole("img");
		await expect(page.getByRole("status", { name: "Loading meetings" })).toBeVisible();
		const whileLoading = await brand.boundingBox();
		release();
		await expect(page.getByRole("link", { name: /Short call/ })).toBeVisible();
		expect((await brand.boundingBox())?.y).toBeCloseTo(whileLoading!.y, 0);

		// At 1000px the 672px sheet leaves just room for the kite: all of it flies beside the sheet, none under its edge.
		await page.setViewportSize({ width: 1000, height: 800 });
		const sheet = (await page.getByRole("main").boundingBox())!;
		await expect.poll(() => kiteStart(page)).toBeGreaterThanOrEqual(sheet.x + sheet.width);

		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto(`/c/${username}/short-call`);
		const outlines = await page.getByRole("combobox", { name: "Time zone" }).evaluate((trigger) => ({
			trigger: getComputedStyle(trigger).borderTopWidth,
			field: getComputedStyle(trigger.parentElement!).borderTopWidth,
		}));
		expect(outlines).toEqual({ trigger: "0px", field: "1px" });

		// The hidden copy that sizes the field to its longest zone is wider than the field on a narrow phone.
		for (const width of [320, 340]) {
			await page.setViewportSize({ width, height: 700 });
			await page.reload();
			await expect(page.getByRole("combobox", { name: "Time zone" })).toBeVisible();
			expect(await fitsWidth(page), `${width}px`).toBe(true);
		}
	} finally {
		await visitor.close();
		await host.api.dispose();
		await admin.dispose();
	}
});

test("the home page names its own address and a card for link previews, and still asks not to be indexed", async ({
	browser,
}) => {
	// A link-preview crawler gets the tags in <head>; a browser may get them streamed later in the page.
	const visitor = await browser.newContext({
		baseURL: BASE_URL,
		storageState: { cookies: [], origins: [] },
		userAgent: "Twitterbot/1.0",
		javaScriptEnabled: false,
	});
	try {
		const page = await visitor.newPage();
		await page.goto("/");
		const meta = (name: string) => page.locator(`head meta[${name}]`);
		await expect(page.locator('head link[rel="canonical"]')).toHaveAttribute("href", /^https?:\/\/[^/]+\/?$/);
		await expect(meta('property="og:url"')).toHaveAttribute("content", /^https?:\/\/[^/]+\/?$/);
		await expect(meta('name="robots"')).toHaveAttribute("content", /noindex/);
		// The picture carries Kite's name, so an install another spec has renamed shows none.
		const branding = await (await visitor.request.get("/api/branding")).json();
		if (branding.appName !== "Kite" || branding.hasCustomIcon) return;
		await expect(meta('name="twitter:card"')).toHaveAttribute("content", "summary_large_image");
		const image = await meta('property="og:image"').getAttribute("content");
		expect(image).toMatch(/^https?:\/\/[^/]+\/social-preview\.jpg$/);
		const file = await visitor.request.get(new URL(image!).pathname);
		expect(file.ok()).toBe(true);
		expect(file.headers()["content-type"]).toContain("image/jpeg");
	} finally {
		await visitor.close();
	}
});
