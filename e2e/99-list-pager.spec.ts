import { mkdirSync } from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";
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

/** Whether a click in the middle of `target`'s edge or centre reaches it, or something else lies over it. */
const reaches = (target: Locator, edge: "top" | "middle" = "middle") =>
	target.evaluate((el, at) => {
		const box = el.getBoundingClientRect();
		const y = at === "top" ? box.top + 2 : box.top + box.height / 2;
		const hit = document.elementFromPoint(box.left + box.width / 2, y);
		return hit === el || el.contains(hit);
	}, edge);

async function openGlassInbox(page: Page, size: { width: number; height: number }) {
	await suppressMailboxTour(page);
	await page.addInitScript(() => localStorage.setItem("kite-layout-sync", "off"));
	await page.setViewportSize(size);
	await page.goto("/inbox?inbox=glass&view=list");
	await expect(page.locator("html")).toHaveAttribute("data-inbox", "glass");
	await expect(next(page)).toBeAttached({ timeout: 60_000 });
	await settled(page);
	// Under the startup screen the arrow keys do nothing.
	await waitForStartupScreen(page);
	const column = page.locator(".glass-list[data-selection-scope]");
	return { column, rows: column.locator("[data-message-row]"), bar: column.locator(".glass-pager") };
}

// 200% zoom: under 500px of height the whole glass column scrolls instead of the list, the pager at its end.
test("in a short glass window a row reached by keyboard is wholly on screen, with nothing over it", async ({
	page,
}) => {
	const api = await apiContext(STORAGE_STATE);
	await deliverMany(api, `Short pager ${uniqueToken()}`, 28);
	await api.dispose();
	const { column, rows, bar } = await openGlassInbox(page, { width: 640, height: 400 });

	const links = column.locator("[data-message-row] a[href]");
	await links.nth(9).focus();
	await expect(links.nth(9)).toBeFocused();
	// The row above is put half over the top edge of the column.
	const columnTop = (await column.boundingBox())!.y;
	await links.nth(8).evaluate((link) => {
		const scroller = link.closest<HTMLElement>("[data-selection-scope]")!;
		const box = link.getBoundingClientRect();
		scroller.scrollTop += box.top + box.height / 2 - scroller.getBoundingClientRect().top;
	});
	expect((await links.nth(8).boundingBox())!.y).toBeLessThan(columnTop);

	await page.keyboard.press("ArrowUp");
	await expect(links.nth(8)).toBeFocused();
	await expect.poll(async () => (await links.nth(8).boundingBox())!.y).toBeGreaterThanOrEqual(columnTop - 1);
	expect(await reaches(rows.nth(8), "top")).toBe(true);
	expect(await reaches(rows.nth(8))).toBe(true);

	// The pager comes after the last row, and is reached there.
	await next(page).scrollIntoViewIfNeeded();
	await expect(next(page)).toBeInViewport({ ratio: 1 });
	const last = (await rows.last().boundingBox())!;
	expect((await bar.boundingBox())!.y).toBeGreaterThanOrEqual(last.y + last.height - 1);
	expect(await reaches(next(page))).toBe(true);
});

// The glass list: the pager is a line under the rows. The first email starts at the top (129-mailbox-tabs measures it),
// and no row passes under or over the pager.
test("in the glass list the pager is a line under the rows that never covers one", async ({ page }) => {
	const api = await apiContext(STORAGE_STATE);
	await deliverMany(api, `Glass pager ${uniqueToken()}`, 28);
	await api.dispose();
	const { column, rows, bar } = await openGlassInbox(page, { width: 1280, height: 800 });
	const row = rows.first();
	await expect(row).toBeVisible();

	// The line holds the count and the arrows alone, with no ground and no blur of its own.
	await expect(bar.getByText(/Pinned|Primary/)).toHaveCount(0);
	await expect(bar.getByText(/^1 - 25 of \d+$/)).toBeVisible();
	const looks = await bar.evaluate((el) =>
		[el, ...el.querySelectorAll("*")].map((part) => {
			const style = getComputedStyle(part);
			return [style.backdropFilter, style.position, part === el ? style.backgroundColor : ""];
		}),
	);
	expect(looks[0]).toEqual(["none", "static", "rgba(0, 0, 0, 0)"]);
	expect(looks.filter(([blur, position]) => blur !== "none" || position === "sticky" || position === "fixed")).toEqual(
		[],
	);

	// Across the list and inside it, under the rows' own scroll area, and the arrows end within the rows' width.
	const scroller = column.locator("[data-density]");
	const [columnBox, scrollerBox, barBox, rowBox, nextBox] = await Promise.all(
		[column, scroller, bar, row, next(page)].map(async (part) => (await part.boundingBox())!),
	);
	expect(barBox.x).toBeLessThanOrEqual(rowBox.x);
	expect(barBox.x + barBox.width).toBeGreaterThanOrEqual(rowBox.x + rowBox.width);
	expect(barBox.y).toBeGreaterThanOrEqual(scrollerBox.y + scrollerBox.height - 1);
	expect(barBox.y + barBox.height).toBeLessThanOrEqual(columnBox.y + columnBox.height + 1);
	expect(nextBox.x + nextBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width);
	expect(Math.min(nextBox.width, nextBox.height)).toBeGreaterThanOrEqual(24);
	// Side by side at the end of the line.
	const previousBox = (await page.getByRole("button", { name: "Previous page" }).boundingBox())!;
	expect(Math.abs(nextBox.x - previousBox.x - previousBox.width)).toBeLessThanOrEqual(8);
	expect(barBox.x + barBox.width - nextBox.x - nextBox.width).toBeLessThanOrEqual(16);
	expect(await reaches(next(page))).toBe(true);
	await shot(page, "glass-line-under-rows");

	// The first row's hover actions have nothing over them.
	await row.hover();
	const actions = row.getByRole("button", { name: /Archive/ });
	await expect(actions.first()).toBeVisible();
	expect(await reaches(actions.first())).toBe(true);

	// Scrolled to its end, the list shows its last row whole above the line, which has not moved.
	await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight));
	const last = rows.last();
	await expect(last).toBeInViewport({ ratio: 1 });
	const lastBox = (await last.boundingBox())!;
	expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(barBox.y + 1);
	expect(await bar.boundingBox()).toEqual(barBox);
	expect(await reaches(next(page))).toBe(true);

	// A row moved to with the keyboard is whole too, at the top edge and at the bottom one.
	const links = column.locator("[data-message-row] a[href]");
	for (const [from, key, to] of [
		[9, "ArrowUp", 8],
		[10, "ArrowDown", 11],
	] as const) {
		await links.nth(from).focus();
		await links.nth(to).evaluate((link, up) => {
			const area = link.closest<HTMLElement>("[data-density]")!;
			const [box, edges] = [link.getBoundingClientRect(), area.getBoundingClientRect()];
			area.scrollTop += box.top + box.height / 2 - (up ? edges.top : edges.bottom);
		}, key === "ArrowUp");
		await page.keyboard.press(key);
		await expect(links.nth(to)).toBeFocused();
		// How far the row sticks out over the top of the list or under the line; less than a pixel is rounding.
		await expect
			.poll(async () => {
				const box = (await links.nth(to).boundingBox())!;
				return Math.max(scrollerBox.y - box.y, box.y + box.height - barBox.y);
			})
			.toBeLessThan(1);
		expect(await reaches(rows.nth(to))).toBe(true);
	}
	await shot(page, "glass-line-keyboard");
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
		const bar = design === "glass" ? page.locator(".glass-pager") : pagerRow(page);
		// Section labels are ordinary rows of the list; the pager's line holds the arrows alone. The glass list starts
		// with the starred mail itself, whose stars say what it is, and names only what follows.
		await expect(list.getByText(/^Pinned/)).toHaveCount(design === "glass" ? 0 : 1);
		if (design === "classic") await expect(list.getByText(/^Pinned/)).toBeVisible();
		if (design === "glass") {
			const rows = list.locator("[data-message-row]");
			const primary = (await list.getByText("Primary", { exact: true }).boundingBox())!;
			const starred = rows.filter({ has: page.locator(".glass-row-starred") });
			const above = await starred.count();
			expect(above).toBeGreaterThanOrEqual(3);
			for (let index = 0; index < above; index++) {
				await expect(rows.nth(index).locator(".glass-row-starred")).toBeVisible();
				expect((await rows.nth(index).boundingBox())!.y).toBeLessThan(primary.y);
			}
			expect((await rows.nth(above).boundingBox())!.y).toBeGreaterThanOrEqual(primary.y + primary.height - 1);
		}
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
		// The Primary label is a row of its own, not behind the line: below it, and in the glass list above it.
		if (design === "glass") expect(labelBox.y + labelBox.height).toBeLessThanOrEqual(barBox.y + 1);
		else expect(labelBox.y + labelBox.height).toBeGreaterThan(barBox.y + barBox.height - 1);
	});
}

// One page, one section: no pager, so the classic section label stands on its own row instead of being lost with it.
// The glass list names a section only beside another.
test("a grouped list on one page, with no pager, still shows its Primary label in the classic design", async ({
	page,
}) => {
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
		await expect(list.getByText("Primary", { exact: true })).toHaveCount(design === "classic" ? 1 : 0);
	}
});
