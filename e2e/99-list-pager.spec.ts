import { mkdirSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { STORAGE_STATE, SUPPORT_ADDRESS } from "./support/constants";
import {
	apiContext,
	openMessage,
	postInbound,
	suppressMailboxTour,
	uniqueToken,
	waitForMessage,
	waitForStartupScreen,
} from "./support/helpers";

test.use({ storageState: STORAGE_STATE });

const SHOTS = process.env.LIST_PAGER_SHOTS;

async function deliverMany(api: Awaited<ReturnType<typeof apiContext>>, label: string, count: number) {
	const mails = Array.from({ length: count }, (_, index) => ({
		from: `"Pager" <pager@outside.test>`,
		to: SUPPORT_ADDRESS,
		subject: `${label} ${index}`,
	}));
	for (const mail of mails) await postInbound(api, mail);
	return Promise.all(mails.map(async (mail) => (await waitForMessage(api, mail.subject)).id));
}

async function shot(page: Page, name: string) {
	if (!SHOTS) return;
	mkdirSync(SHOTS, { recursive: true });
	await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

const settled = (page: Page) => expect(page.getByText("STEP 5/5")).toBeHidden();
const next = (page: Page) => page.getByRole("button", { name: "Next page" });
const pagerRow = (page: Page) => next(page).locator("xpath=ancestor::div[contains(@class,'z-20')][1]");

test("the pager shares the first label's row and stays reachable and uncovered", async ({ page }) => {
	const api = await apiContext(STORAGE_STATE);
	const token = uniqueToken();
	await deliverMany(api, `Pager ${token}`, 28);
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto("/inbox");
	const mine = page.getByRole("main").getByText(new RegExp(`^Pager ${token} \\d+$`));
	await expect(mine.first()).toBeVisible();
	await settled(page);
	await openMessage(page, new RegExp(`^Pager ${token} \\d+$`));

	const list = page.getByRole("list", { name: "Inbox" });
	const label = list.getByText("Primary", { exact: true });
	await expect(label).toBeVisible();
	await expect(next(page)).toBeVisible();
	const labelBox = (await label.boundingBox())!;
	const nextBox = (await next(page).boundingBox())!;
	// Same row: the label's vertical span contains the arrow's centre, and the arrow is right of the label.
	const centre = nextBox.y + nextBox.height / 2;
	expect(centre).toBeGreaterThan(labelBox.y);
	expect(centre).toBeLessThan(labelBox.y + labelBox.height);
	expect(nextBox.x).toBeGreaterThan(labelBox.x + labelBox.width);
	expect(nextBox.width).toBeGreaterThanOrEqual(24);
	expect(nextBox.height).toBeGreaterThanOrEqual(24);
	// The only direct children of the list are list items.
	expect(await list.evaluate((el) => [...el.children].every((child) => child.getAttribute("role") !== "button"))).toBe(
		true,
	);
	await shot(page, "inline-pager");

	// Scrolled: the pager is still on screen and is what a click at its position reaches.
	await list.evaluate((el) => {
		const scroller = el.parentElement!;
		scroller.scrollTop = scroller.scrollHeight;
	});
	await expect(next(page)).toBeInViewport();
	expect(
		await next(page).evaluate((el) => {
			const r = el.getBoundingClientRect();
			const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
			return hit === el || el.contains(hit);
		}),
	).toBe(true);

	// Keyboard focus on a row scrolled up past the top edge lands below the pager, not under it.
	const rows = list.locator("div.group");
	const bar = (await pagerRow(page).boundingBox())!;
	const target = rows.nth(4);
	await target.locator("a").first().focus();
	await expect(target.locator("a").first()).toBeFocused();
	await expect.poll(async () => (await target.boundingBox())!.y).toBeGreaterThanOrEqual(bar.y + bar.height - 1);
	await shot(page, "focus-below-pager");
});

test("a list without a section label shows the pager in a slim row", async ({ page }) => {
	const api = await apiContext(STORAGE_STATE);
	const token = uniqueToken();
	const ids = await deliverMany(api, `Slim ${token}`, 28);
	const trashed = await api.post("/api/messages/bulk", { data: { messageIds: ids, action: "trash" } });
	expect(trashed.ok(), await trashed.text()).toBe(true);
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto("/trash");
	await expect(next(page)).toBeVisible();
	await settled(page);
	const row = (await pagerRow(page).boundingBox())!;
	expect(row.height).toBeLessThanOrEqual(33);
	await shot(page, "slim-row");

	// A selection in the full-width layout hides the pager, as the header did.
	await page.setViewportSize({ width: 390, height: 844 });
	await page.reload();
	await expect(next(page)).toBeVisible();
	await settled(page);
	// The select-all checkbox is always in the header; no "Select" mode is needed to check a row either.
	await page.getByRole("main").getByRole("checkbox").nth(1).check();
	await expect(next(page)).toBeHidden();
	await shot(page, "selection-state");
});

// 200% zoom: under 500px of height the whole glass column scrolls instead of the list, and it needs the same clearance.
test("in a short glass window a row reached by keyboard lands below the pager, not under it", async ({ page }) => {
	const api = await apiContext(STORAGE_STATE);
	await deliverMany(api, `Short pager ${uniqueToken()}`, 28);
	await api.dispose();
	await suppressMailboxTour(page);
	await page.addInitScript(() => localStorage.setItem("kite-layout-sync", "off"));
	await page.setViewportSize({ width: 640, height: 400 });
	await page.goto("/inbox?inbox=glass&view=list");
	await expect(page.locator("html")).toHaveAttribute("data-inbox", "glass");
	await expect(next(page)).toBeAttached({ timeout: 60_000 });
	await settled(page);
	// Under the startup screen the arrow keys do nothing.
	await waitForStartupScreen(page);

	const column = page.locator(".glass-list[data-selection-scope]");
	const links = column.locator("[data-message-row] a[href]");
	await links.nth(9).focus();
	await expect(links.nth(9)).toBeFocused();
	// The row above is put at the very top of the column, where the pager floats over it.
	await links.nth(8).evaluate((link) => {
		const scroller = link.closest<HTMLElement>("[data-selection-scope]")!;
		scroller.scrollTop += link.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
	});
	const bar = (await column.locator("[data-list-bar]").boundingBox())!;
	expect((await links.nth(8).boundingBox())!.y).toBeLessThan(bar.y + bar.height - 1);

	await page.keyboard.press("ArrowUp");
	await expect(links.nth(8)).toBeFocused();
	await expect.poll(async () => (await links.nth(8).boundingBox())!.y).toBeGreaterThanOrEqual(bar.y + bar.height - 1);
});

// The glass list: the label and the pager are one header line on the sheet, not a lighter box laid over the first row.
test("in the glass list the label and the pager are one transparent line that never covers a row", async ({ page }) => {
	const api = await apiContext(STORAGE_STATE);
	await deliverMany(api, `Glass pager ${uniqueToken()}`, 28);
	await api.dispose();
	await suppressMailboxTour(page);
	await page.addInitScript(() => localStorage.setItem("kite-layout-sync", "off"));
	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto("/inbox?inbox=glass&view=list");
	await expect(page.locator("html")).toHaveAttribute("data-inbox", "glass");
	await expect(next(page)).toBeVisible({ timeout: 60_000 });
	await settled(page);

	const column = page.locator(".glass-list[data-selection-scope]");
	const bar = column.locator("[data-list-bar]");
	const row = column.locator("[data-message-row]").first();
	await expect(row).toBeVisible();
	// The header line holds the label and the arrows; it has no ground of its own at rest.
	await expect(bar.getByText("Primary", { exact: true })).toBeVisible();
	const fills = await bar.evaluate((el) => [
		getComputedStyle(el).backgroundColor,
		getComputedStyle(el.querySelector("[data-list-bar-surface]")!).backgroundColor,
	]);
	expect(fills).toEqual(["rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)"]);

	const barBox = (await bar.boundingBox())!;
	const rowBox = (await row.boundingBox())!;
	const nextBox = (await next(page).boundingBox())!;
	// Across the list, above the first row without touching it, and the arrows end within the rows' own width.
	expect(barBox.x).toBeLessThanOrEqual(rowBox.x);
	expect(barBox.x + barBox.width).toBeGreaterThanOrEqual(rowBox.x + rowBox.width);
	expect(rowBox.y).toBeGreaterThanOrEqual(barBox.y + barBox.height - 1);
	expect(nextBox.x + nextBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width);
	await shot(page, "glass-header-line");

	// The first row's hover actions are not under the header line.
	await row.hover();
	const actions = row.getByRole("button", { name: /Archive/ });
	await expect(actions.first()).toBeVisible();
	const actionBox = (await actions.first().boundingBox())!;
	expect(actionBox.y).toBeGreaterThanOrEqual(barBox.y + barBox.height - 1);

	// Scrolled, the line is stuck at the top of the list: the rows are blurred behind it and a hairline marks its edge.
	const scroller = column.locator("[data-density]");
	await scroller.evaluate((el) => (el.scrollTop = 200));
	await expect.poll(async () => (await row.boundingBox())!.y).toBeLessThan(barBox.y);
	// The scroll-state query applies a frame after the scroll, so the stuck surface is polled.
	const surfaceOf = () =>
		bar.evaluate((el) => {
			const surface = getComputedStyle(el.querySelector("[data-list-bar-surface]")!);
			return { blur: surface.backdropFilter, edge: surface.boxShadow, fill: surface.backgroundColor };
		});
	await expect.poll(async () => (await surfaceOf()).edge).not.toBe("none");
	await expect.poll(async () => (await surfaceOf()).blur).toContain("blur");
	expect((await surfaceOf()).fill).toBe("rgba(0, 0, 0, 0)");
	const top = await bar.evaluate(
		(el) => el.getBoundingClientRect().top - el.closest("[data-density]")!.getBoundingClientRect().top,
	);
	expect(top).toBe(0);
	await shot(page, "glass-header-line-stuck");
});

// Starred mail on the page is grouped as Pinned above Primary: one stuck label would name the wrong section.
for (const design of ["glass", "classic"] as const) {
	test(`in the ${design} list with Pinned and Primary sections the pager line carries no section label`, async ({
		page,
	}) => {
		const api = await apiContext(STORAGE_STATE);
		const label = `Starred pager ${uniqueToken()}`;
		await deliverMany(api, label, 28);
		// The list sorts by arrival second, so the first three sent are not necessarily on page one: star the first
		// three rows page one really holds (the same order and size the list asks for).
		const pageOne = await api.get("/api/messages?status=received&group=thread&limit=25");
		expect(pageOne.ok()).toBe(true);
		const rows = ((await pageOne.json()) as { messages: { id: string; subject: string | null }[] }).messages;
		const onPage = rows.filter((message) => message.subject?.startsWith(label)).slice(0, 3);
		expect(onPage).toHaveLength(3);
		for (const { id } of onPage) expect((await api.post(`/api/messages/${id}/star`)).ok()).toBe(true);
		await api.dispose();
		await suppressMailboxTour(page);
		await page.addInitScript(() => localStorage.setItem("kite-layout-sync", "off"));
		await page.setViewportSize({ width: 1280, height: 800 });
		await page.goto(`/inbox?inbox=${design}&view=list`);
		await expect(next(page)).toBeVisible({ timeout: 60_000 });
		await settled(page);

		const list = page.getByRole("list", { name: "Inbox" });
		const bar = pagerRow(page);
		// Both section labels are ordinary rows of the list; the pager's line holds the arrows alone.
		await expect(list.getByText(/^Pinned/)).toBeVisible();
		await expect(list.getByText("Primary", { exact: true })).toBeVisible();
		await expect(bar.getByText(/Pinned|Primary/)).toHaveCount(0);
		await shot(page, `${design}-pinned-primary`);

		// Scrolled past the Pinned label, the stuck line still says nothing about a section.
		const scroller = list.locator("xpath=..");
		await scroller.evaluate((el) => (el.scrollTop = 150));
		await expect(next(page)).toBeInViewport();
		await expect(bar.getByText(/Pinned|Primary/)).toHaveCount(0);
		const barBox = (await bar.boundingBox())!;
		const labelBox = (await list.getByText("Primary", { exact: true }).boundingBox())!;
		// The Primary label is its own row below the line, not behind it.
		expect(labelBox.y + labelBox.height).toBeGreaterThan(barBox.y + barBox.height - 1);
	});
}

// One page, one section: no pager, so the section label stands on its own row instead of being lost with it.
test("a grouped list on one page, with no pager, still shows its Primary label", async ({ page }) => {
	const api = await apiContext(STORAGE_STATE);
	const token = uniqueToken();
	await deliverMany(api, `Single page ${token}`, 3);
	await api.dispose();
	await suppressMailboxTour(page);
	await page.addInitScript(() => localStorage.setItem("kite-layout-sync", "off"));
	await page.setViewportSize({ width: 1280, height: 800 });
	for (const design of ["glass", "classic"]) {
		await page.goto(`/inbox?inbox=${design}&view=list&q=${encodeURIComponent(`Single page ${token}`)}`);
		const list = page.getByRole("list", { name: "Inbox" });
		await expect(list.locator("[data-message-row]")).toHaveCount(3, { timeout: 60_000 });
		await settled(page);
		await expect(next(page)).toHaveCount(0);
		await expect(list.getByText("Primary", { exact: true })).toBeVisible();
	}
});
