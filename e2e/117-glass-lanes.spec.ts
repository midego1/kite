import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { createSignedInAccount } from "./support/auto-read";
import { STORAGE_STATE } from "./support/constants";
import { apiContext, deliverInbound, suppressMailboxTour, uniqueToken, waitForStartupScreen } from "./support/helpers";
import { openMailSearch } from "./support/list-header";
import { widenGlassRail } from "./support/nav";
import { turnScreenerOff } from "./support/screener";

// Side by side in the glass design: one lane per mailbox with its own list, count, search line and keys, the whole width
// theirs until a message opens beside them (from 1200px) or in their place (below it), and lanes swiped one at a time on
// a phone.

test.describe.configure({ mode: "serial" });

let user: Awaited<ReturnType<typeof createSignedInAccount>>;
let storageState: Awaited<ReturnType<APIRequestContext["storageState"]>>;
let token: string;
/** The four mailboxes in the sidebar's order, by address. */
let addresses: string[];
/** What each one's tab says: its display name, else the part of the address before the @. */
let names: string[];
let ids: string[];

test.beforeAll(async () => {
	test.setTimeout(300_000);
	token = uniqueToken("lane");
	const admin = await apiContext(STORAGE_STATE);
	user = await createSignedInAccount(admin, `ln${token.slice(-8)}`);
	const { domains } = (await (await admin.get("/api/domains")).json()) as { domains: { id: string }[] };
	for (const name of ["desk", "help", "bills"]) {
		const created = await admin.post("/api/mailboxes", {
			data: { domainId: domains[0]!.id, localPart: `${name}${token}`, ownerUserId: user.id },
		});
		expect(created.ok(), await created.text()).toBe(true);
	}
	await admin.dispose();
	const { mailboxes } = (await (await user.api.get("/api/mailboxes")).json()) as {
		mailboxes: { id: string; localPart: string; hostname: string; displayName: string | null }[];
	};
	ids = mailboxes.map((mailbox) => mailbox.id);
	addresses = mailboxes.map((mailbox) => `${mailbox.localPart}@${mailbox.hostname}`);
	names = mailboxes.map((mailbox) => mailbox.displayName ?? mailbox.localPart);
	for (const id of ids) await turnScreenerOff(user.api, id);
	const design = await user.api.patch("/api/settings/layout", { data: { layout: { inboxDesign: "glass" } } });
	expect(design.ok(), await design.text()).toBe(true);
	// Two unread in the second mailbox, one in the first, none in the third, and the fourth holds one read message.
	const mail: [number, string][] = [
		[0, `${token} first home`],
		[1, `${token} desk one`],
		[1, `${token} desk two`],
		[3, `${token} bills paid`],
	];
	// "desk one" is long, so its reader has to scroll on its own below 1200px.
	const long = Array.from({ length: 80 }, (_, line) => `Line ${line + 1} of a long message.`).join("\n\n");
	for (const [index, subject] of mail)
		await deliverInbound(user.api, {
			from: `"Outside Sender" <sender@outside.test>`,
			to: addresses[index]!,
			subject,
			...(subject.endsWith("desk one") ? { text: long } : {}),
		});
	const { messages } = (await (
		await user.api.get(`/api/messages?mailboxId=${ids[3]}&status=received&direction=inbound`)
	).json()) as { messages: { id: string }[] };
	const read = await user.api.post("/api/messages/bulk", {
		data: { action: "read", messageIds: messages.map((message) => message.id) },
	});
	expect(read.ok(), await read.text()).toBe(true);
	storageState = await user.api.storageState();
});

test.afterAll(async () => {
	await user?.api.dispose();
});

async function openPage(
	browser: Browser,
	{ width = 1440, height = 900, phone = false } = {},
): Promise<{ page: Page; errors: string[] }> {
	const context = await browser.newContext({
		storageState,
		viewport: { width, height },
		...(phone ? { isMobile: true, hasTouch: true } : {}),
	});
	const page = await context.newPage();
	await suppressMailboxTour(page);
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => {
		if (message.type() === "error") errors.push(message.text());
	});
	return { page, errors };
}

const lanes = (page: Page) => page.getByRole("group", { name: "Mailboxes side by side" });
const lane = (page: Page, index: number) => lanes(page).getByRole("region", { name: names[index], exact: true });
const laneCount = (page: Page, index: number) => lane(page, index).locator("[data-lane-count]");
const viewSwitch = (page: Page) => page.getByRole("group", { name: "View", exact: true });
const row = (page: Page, subject: string) => page.locator("[data-message-row]", { hasText: subject });

/** Chooses a mailbox in the panel of the strip's "More", which lists them with everything the strip has no room for. */
async function chooseInMore(page: Page, index: number) {
	await page.locator('[data-glass-sheet="far"]').getByRole("button", { name: "More", exact: true }).click();
	await page
		.getByRole("dialog", { name: "More" })
		.getByRole("button", { name: new RegExp(names[index]!) })
		.click();
}

async function openLanes(page: Page, query = "?inbox=glass&view=lanes") {
	await page.goto(`/inbox${query}`);
	await expect(lanes(page)).toBeVisible({ timeout: 60_000 });
	await expect(row(page, `${token} first home`)).toBeVisible({ timeout: 30_000 });
	// A row under the startup screen already counts as visible, and keys do nothing there.
	await waitForStartupScreen(page);
}

test("the switch and v turn the list into lanes and back, and the choice follows the account", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await page.goto("/inbox?inbox=glass");
	await expect(viewSwitch(page).getByRole("button", { name: "List" })).toHaveAttribute("aria-pressed", "true", {
		timeout: 60_000,
	});
	const saved = page.waitForRequest(
		(request) => request.url().includes("/api/settings/layout") && request.method() === "PATCH",
	);
	await viewSwitch(page).getByRole("button", { name: "Side by side" }).click();
	expect((await saved).postDataJSON()).toMatchObject({ layout: { inboxView: "lanes" } });
	await expect(lanes(page)).toBeVisible();
	await expect(lane(page, 0)).toBeVisible();
	await expect(page.locator("html")).toHaveAttribute("data-inbox-view", "lanes");

	// v toggles, outside a field.
	await page.locator("body").press("v");
	await expect(lanes(page)).toHaveCount(0);
	await expect(page.locator("[data-glass-collection][role='list']")).toBeVisible();
	// The first v's save is debounced and may still go out after this waiter is set, so match the second one's value.
	const savedAgain = page.waitForRequest(
		(request) =>
			request.url().includes("/api/settings/layout") &&
			request.method() === "PATCH" &&
			request.postDataJSON()?.layout?.inboxView === "lanes",
	);
	await page.locator("body").press("v");
	await expect(lanes(page)).toBeVisible();
	await savedAgain;

	// A reload keeps it, and so does a browser that has only the account's layout.
	await page.reload();
	await expect(lanes(page)).toBeVisible({ timeout: 60_000 });
	const { page: other } = await openPage(browser);
	await other.goto("/inbox?inbox=glass");
	await expect(lanes(other)).toBeVisible({ timeout: 60_000 });
	await other.context().close();
	expect(errors).toEqual([]);
	await page.context().close();
});

test("each lane has its own list and count, in the sidebar's order", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await openLanes(page);
	await expect(lanes(page).getByRole("region")).toHaveCount(4);
	const order = await lanes(page)
		.getByRole("region")
		// Each lane is named by its heading (aria-labelledby), which is the mailbox's name.
		.evaluateAll((regions) =>
			regions.map((region) => document.getElementById(region.getAttribute("aria-labelledby") ?? "")?.textContent),
		);
	expect(order).toEqual(names);
	// The address its name stands for is said with it.
	await expect(lane(page, 1)).toHaveAccessibleDescription(`${addresses[1]} 2 unread`);
	await expect(laneCount(page, 0)).toHaveText("1 unread");
	await expect(laneCount(page, 1)).toHaveText("2 unread");
	await expect(laneCount(page, 2)).toHaveText("All read");
	await expect(lane(page, 1).getByText(`${token} desk two`)).toBeVisible();
	await expect(lane(page, 0).getByText(`${token} desk two`)).toHaveCount(0);
	// A lane says its mailbox in its head, so its rows carry no tag.
	await expect(lane(page, 1).getByTestId("message-mailbox-label")).toHaveCount(0);
	await expect(lane(page, 2).getByText("Inbox is clear")).toBeVisible();
	expect(errors).toEqual([]);
	await page.context().close();
});

test("a search runs in every lane, each with its own matches", async ({ browser }) => {
	const { page } = await openPage(browser);
	await openLanes(page);
	await (await openMailSearch(page)).fill(`${token} desk`);
	await expect(laneCount(page, 1)).toHaveText("2 matches");
	await expect(lane(page, 0).getByText("No mail matches")).toBeVisible();
	await expect(row(page, `${token} first home`)).toHaveCount(0);
	await page.context().close();
});

test("Left and Right move between lanes, j and k within one", async ({ browser }) => {
	const { page } = await openPage(browser);
	await openLanes(page);
	await expect(row(page, `${token} desk two`)).toBeVisible();
	await row(page, `${token} first home`).locator("a[href]").focus();
	await page.keyboard.press("ArrowRight");
	await expect(row(page, `${token} desk two`).locator("a[href]")).toBeFocused();
	await page.keyboard.press("j");
	await expect(row(page, `${token} desk one`).locator("a[href]")).toBeFocused();
	// The third lane is empty, so Right goes on to the fourth.
	await page.keyboard.press("ArrowRight");
	await expect(row(page, `${token} bills paid`).locator("a[href]")).toBeFocused();
	await page.keyboard.press("ArrowLeft");
	await expect(row(page, `${token} desk two`).locator("a[href]")).toBeFocused();
	// Left and Right belong to the lanes, so Tab and Shift+Tab reach the row's own controls and come back.
	await page.keyboard.press("Tab");
	await expect(row(page, `${token} desk two`).locator("button:focus")).toHaveCount(1);
	await page.keyboard.press("Shift+Tab");
	await expect(row(page, `${token} desk two`).locator("a[href]")).toBeFocused();
	await page.context().close();
});

test("Right into a lane still loading that turns out empty goes on to the next one", async ({ browser }) => {
	const { page } = await openPage(browser, { width: 1200 });
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route(
		(url) => url.pathname === "/api/messages" && url.searchParams.get("mailboxId") === ids[2],
		async (route) => {
			await held;
			await route.continue();
		},
	);
	await openLanes(page);
	await expect(lane(page, 2)).toHaveAttribute("aria-busy", "true");
	await row(page, `${token} desk two`).locator("a[href]").focus();
	await page.keyboard.press("ArrowRight");
	release();
	await expect(row(page, `${token} bills paid`).locator("a[href]")).toBeFocused();
	await page.context().close();
});

test("four lanes scroll sideways, and a lane out of sight asks for nothing until it is shown", async ({ browser }) => {
	const { page } = await openPage(browser, { width: 800 });
	const asked: string[] = [];
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (url.pathname === "/api/messages" && url.searchParams.get("mailboxId"))
			asked.push(url.searchParams.get("mailboxId")!);
	});
	await openLanes(page);
	const scroller = lanes(page);
	expect(await scroller.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
	await expect(lane(page, 3)).not.toBeInViewport({ ratio: 0.9 });
	expect(asked).not.toContain(ids[3]);
	await scroller.evaluate((element) => element.scrollBy({ left: element.scrollWidth }));
	await expect(row(page, `${token} bills paid`)).toBeVisible();
	expect(asked).toContain(ids[3]);
	await page.context().close();
});

test("Right into a lane that has not loaded shows it, and the focus lands there once its rows arrive", async ({
	browser,
}) => {
	const { page } = await openPage(browser, { width: 800 });
	await openLanes(page);
	await expect(lane(page, 3)).not.toBeInViewport({ ratio: 0.9 });
	await row(page, `${token} desk two`).locator("a[href]").focus();
	await page.keyboard.press("ArrowRight");
	await expect(row(page, `${token} bills paid`).locator("a[href]")).toBeFocused();
	await expect(lane(page, 3)).toBeInViewport({ ratio: 0.9 });
	await page.context().close();
});

test("below 1200px an open message takes the lanes' place, and Back returns to them", async ({ browser }) => {
	const { page, errors } = await openPage(browser, { width: 1024 });
	await openLanes(page);
	await row(page, `${token} desk one`).locator("a[href]").click();
	await expect(page.getByRole("heading", { name: `${token} desk one` })).toBeVisible();
	await expect(lanes(page)).toHaveCount(0);
	// The reader keeps to the page's height: a long message scrolls in the reader, never the page around it.
	const reader = page.locator("[data-reader-scroll]");
	await expect.poll(() => reader.evaluate((element) => element.scrollHeight > element.clientHeight + 100)).toBe(true);
	const geometry = await reader.evaluate((element) => {
		let outer = element.parentElement;
		while (outer && !(outer.scrollHeight > outer.clientHeight + 1 && getComputedStyle(outer).overflowY !== "hidden"))
			outer = outer.parentElement;
		return {
			bottom: element.getBoundingClientRect().bottom,
			viewport: window.innerHeight,
			pageScrolls: document.documentElement.scrollHeight > window.innerHeight,
			outer: outer?.tagName ?? null,
		};
	});
	expect(geometry.bottom).toBeLessThanOrEqual(geometry.viewport);
	expect(geometry).toMatchObject({ pageScrolls: false, outer: null });
	await page.getByRole("button", { name: "Back to Inbox" }).first().click();
	await expect(lanes(page)).toBeVisible();

	// With a message in their place, v still switches the view, and one mailbox chosen in the strip's More is its list.
	const html = page.locator("html");
	await row(page, `${token} desk one`).locator("a[href]").click();
	await expect(page.getByRole("heading", { name: `${token} desk one` })).toBeVisible();
	await page.locator("body").press("v");
	await expect(html).toHaveAttribute("data-inbox-view", "list");
	await page.locator("body").press("v");
	await expect(html).toHaveAttribute("data-inbox-view", "lanes");
	await chooseInMore(page, 1);
	await expect(html).toHaveAttribute("data-inbox-view", "list");
	await expect(page.locator("[data-glass-collection][role='list']")).toBeVisible();
	await expect(lanes(page)).toHaveCount(0);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("choosing one mailbox in the wide rail returns to its list", async ({ browser }) => {
	const { page } = await openPage(browser);
	await widenGlassRail(page);
	await openLanes(page);
	await page
		.locator('[data-glass-sheet="far"]')
		.getByRole("button", { name: new RegExp(names[1]!) })
		.click();
	await expect(lanes(page)).toHaveCount(0);
	await expect(viewSwitch(page).getByRole("button", { name: "List" })).toHaveAttribute("aria-pressed", "true");
	await viewSwitch(page).getByRole("button", { name: "Side by side" }).click();
	await expect(lanes(page).getByRole("region")).toHaveCount(4);
	await page.context().close();
});

/** A user folder of the second mailbox, reached from Side by side with it as the account's stored view. */
async function openFolderWithLanesStored(page: Page, name: string) {
	const created = await user.api.post("/api/folders", { data: { mailboxId: ids[1], name: `${name} ${token}` } });
	expect(created.ok(), await created.text()).toBe(true);
	const folder = (await created.json()) as { id: string };
	// The lanes choose All mailboxes. Their `?view=lanes` lasts one page load, so the view is also saved as the switch
	// saves it; without that the folder would already read "list" and the tests would prove nothing.
	await openLanes(page);
	const stored = await user.api.patch("/api/settings/layout", { data: { layout: { inboxView: "lanes" } } });
	expect(stored.ok(), await stored.text()).toBe(true);
	await page.goto(`/folders/${folder.id}`);
	await expect(page.locator("[data-glass-collection]")).toBeVisible({ timeout: 60_000 });
	await expect(page.locator("html")).toHaveAttribute("data-inbox-view", "lanes");
}

async function expectOneMailboxList(page: Page) {
	await expect(page).toHaveURL(/\/inbox/);
	await expect(page.locator("[data-glass-collection][role='list']")).toBeVisible();
	await expect(lanes(page)).toHaveCount(0);
	await expect(page.locator("html")).toHaveAttribute("data-inbox-view", "list");
}

test("choosing a mailbox in the strip's More from a user folder opens its list", async ({ browser }) => {
	const { page } = await openPage(browser);
	await openFolderWithLanesStored(page, "Lane folder");
	await chooseInMore(page, 1);
	await expectOneMailboxList(page);
	await expect(row(page, `${token} desk one`)).toBeVisible();
	await page.context().close();
});

test("choosing a mailbox in the account menu from a user folder opens its list", async ({ browser }) => {
	const { page } = await openPage(browser);
	await openFolderWithLanesStored(page, "Menu folder");
	await page.getByRole("button", { name: "Open account menu" }).click();
	await page.getByRole("button", { name: /^Inboxes \(\d+\)/ }).click();
	// The menu's row, not the rail's mailbox of the same address underneath it.
	await page
		.locator('[data-placement="sidebar"]')
		.getByRole("button", { name: new RegExp(addresses[1]!) })
		.click();
	await expectOneMailboxList(page);
	await expect(row(page, `${token} desk one`)).toBeVisible();
	await page.context().close();
});

test("Show one mailbox in the command palette from a user folder opens a list, not the lanes", async ({ browser }) => {
	const { page } = await openPage(browser);
	await openFolderWithLanesStored(page, "Palette folder");
	const palette = page.getByRole("dialog", { name: "Command palette" });
	await expect(async () => {
		if (!(await palette.isVisible())) await page.keyboard.press("Control+k");
		await expect(palette).toBeVisible({ timeout: 1000 });
	}).toPass();
	await palette.getByRole("combobox", { name: "Search commands" }).fill("Show one mailbox");
	await palette.getByRole("option", { name: /Show one mailbox/ }).click();
	await expectOneMailboxList(page);
	await page.context().close();
});

test("on a phone the lanes are swiped one at a time", async ({ browser }) => {
	const { page, errors } = await openPage(browser, { width: 390, height: 844, phone: true });
	await openLanes(page);
	const box = (await lanes(page).boundingBox())!;
	const cdp = await page.context().newCDPSession(page);
	// A finger drawn from the right towards the left, a step a frame, as a swipe is.
	const y = Math.round(box.y + box.height / 2);
	const from = Math.round(box.x + box.width * 0.8);
	const to = Math.round(box.x + box.width * 0.25);
	const swipe = async () => {
		await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: from, y }] });
		for (let step = 1; step <= 10; step++) {
			await page.waitForTimeout(16);
			await cdp.send("Input.dispatchTouchEvent", {
				type: "touchMove",
				touchPoints: [{ x: Math.round(from + ((to - from) * step) / 10), y }],
			});
		}
		await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
	};
	const settledOnSecond = () =>
		page.evaluate(() => {
			const scroller = document.querySelector<HTMLElement>(".glass-lanes")!;
			const second = scroller.querySelectorAll<HTMLElement>("[data-lane]")[1]!;
			return Math.abs(second.getBoundingClientRect().left - scroller.getBoundingClientRect().left) < 2;
		});
	// Mandatory snapping settles on the second lane, with the next one peeking in. A busy headless browser now and then
	// drops a synthetic gesture, so the swipe is tried again until one lands.
	await expect(async () => {
		if (!(await settledOnSecond())) await swipe();
		await expect.poll(settledOnSecond, { timeout: 5_000 }).toBe(true);
	}).toPass({ timeout: 45_000 });
	await expect(row(page, `${token} desk two`)).toBeInViewport();
	expect(errors).toEqual([]);
	await page.context().close();
});

// Last, since it archives a message the tests above read.
test("archiving from the reader goes on to the next message of the same lane", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await openLanes(page);
	await row(page, `${token} desk two`).locator("a[href]").click();
	await expect(page.getByRole("heading", { name: `${token} desk two` })).toBeVisible();
	// The reader goes on only once its own neighbours have loaded.
	await expect(page.getByRole("button", { name: "Older email" })).toBeEnabled();
	await page.locator("[data-glass-reader]").getByRole("button", { name: "Archive (e)" }).click();
	await expect(page.getByRole("heading", { name: `${token} desk one` })).toBeVisible();
	await expect(page).toHaveURL(/\/inbox\/[^/?]+/);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the lanes have the page to themselves until a message opens, and no kite flies behind them", async ({
	browser,
}) => {
	const { page, errors } = await openPage(browser);
	await openLanes(page);
	/** The last CSS pixel across holding an opaque cell, 0 without one: only the kite, its tail and bows are opaque. */
	const kiteEnd = () =>
		page.locator(".glass-sky canvas.pixel-sky").evaluate((element: HTMLCanvasElement) => {
			const { data } = element.getContext("2d")!.getImageData(0, 0, element.width, element.height);
			let last = -1;
			for (let i = 3; i < data.length; i += 4) if (data[i] === 255) last = Math.max(last, (i >> 2) % element.width);
			return ((last + 1) * element.getBoundingClientRect().width) / element.width;
		});
	const endOf = async (index: number) => {
		const box = (await lane(page, index).boundingBox())!;
		return box.x + box.width;
	};
	await expect(page.locator("[data-glass-reader]")).toHaveCount(0);
	expect(await endOf(3)).toBeGreaterThan(1440 - 24);
	await expect.poll(kiteEnd).toBe(0);

	// Opening a message makes room for it beside the lanes, and its own lane stays in view.
	await row(page, `${token} bills paid`).locator("a[href]").click();
	await expect(page.getByRole("heading", { name: `${token} bills paid` })).toBeVisible();
	const reader = (await page.locator("[data-glass-reader]").boundingBox())!;
	expect(reader.x + reader.width).toBeGreaterThan(1440 - 24);
	await expect.poll(() => endOf(3)).toBeLessThanOrEqual(reader.x);
	await expect(lane(page, 3)).toBeInViewport({ ratio: 0.9 });
	expect(await kiteEnd()).toBe(0);

	// The list view keeps the sky's own place for it.
	await page.locator("body").press("v");
	await expect(lanes(page)).toHaveCount(0);
	await expect.poll(kiteEnd).toBeGreaterThan(0);
	expect(errors).toEqual([]);
	await page.context().close();
});
