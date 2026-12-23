import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { createSignedInAccount } from "./support/auto-read";
import { STORAGE_STATE } from "./support/constants";
import { apiContext, deliverInbound, suppressMailboxTour, uniqueToken, waitForStartupScreen } from "./support/helpers";
import { turnScreenerOff } from "./support/screener";
import { openNavFolders, openNavMore, turnShortcutsOff, widenGlassRail } from "./support/nav";

// The glass design's rail at full width: smoked glass at the start edge, folders that mark the place and mailboxes that
// filter it, and below 1024px a drawer that opens from the list's header. It starts as a narrow strip, which has its
// tests in 129-mailbox-tabs.spec.ts; these pages are of someone who widened it.

test.describe.configure({ mode: "serial" });

let user: Awaited<ReturnType<typeof createSignedInAccount>>;
let storageState: Awaited<ReturnType<APIRequestContext["storageState"]>>;
let homeAddress: string;
let workId: string;
let subjects: { home: string; work: string; second: string; filed: string };

test.beforeAll(async () => {
	test.setTimeout(240_000);
	const token = uniqueToken("rail");
	subjects = {
		home: `${token} at home`,
		work: `${token} for work`,
		second: `${token} more work`,
		filed: `${token} filed away`,
	};
	const admin = await apiContext(STORAGE_STATE);
	user = await createSignedInAccount(admin, `rl${token.slice(-8)}`);
	const { domains } = (await (await admin.get("/api/domains")).json()) as { domains: { id: string }[] };
	const created = await admin.post("/api/mailboxes", {
		data: { domainId: domains[0]!.id, localPart: `desk${token}`, displayName: "Work desk", ownerUserId: user.id },
	});
	expect(created.ok(), await created.text()).toBe(true);
	workId = ((await created.json()) as { id: string }).id;
	await admin.dispose();
	await turnScreenerOff(user.api, workId);
	const folder = await user.api.post("/api/folders", {
		data: { mailboxId: user.mailboxId, name: "Receipts", color: "#dc2626" },
	});
	expect(folder.ok(), await folder.text()).toBe(true);
	const { mailboxes } = (await (await user.api.get("/api/mailboxes")).json()) as {
		mailboxes: { id: string; localPart: string; hostname: string }[];
	};
	const address = (id: string) => {
		const mailbox = mailboxes.find((item) => item.id === id)!;
		return `${mailbox.localPart}@${mailbox.hostname}`;
	};
	homeAddress = address(user.mailboxId);
	for (const [subject, to] of [
		[subjects.home, homeAddress],
		[subjects.work, address(workId)],
		[subjects.second, address(workId)],
	] as const)
		await deliverInbound(user.api, { from: `"Outside Sender" <sender@outside.test>`, to, subject });
	// Unread but archived: counted in the mailbox's unread, never in its Inbox, which is what the rail shows.
	const filed = await deliverInbound(user.api, {
		from: `"Outside Sender" <sender@outside.test>`,
		to: address(workId),
		subject: subjects.filed,
	});
	const archived = await user.api.post("/api/messages/bulk", { data: { action: "archive", messageIds: [filed.id] } });
	expect(archived.ok(), await archived.text()).toBe(true);
	storageState = await user.api.storageState();
});

test.afterAll(async () => {
	await user?.api.dispose();
});

async function openPage(
	browser: Browser,
	{ width = 1400, height = 900, theme = "light", phone = false } = {},
): Promise<{ page: Page; errors: string[] }> {
	const context = await browser.newContext({
		storageState,
		viewport: { width, height },
		...(phone ? { isMobile: true, hasTouch: true } : {}),
	});
	await context.addInitScript((value) => localStorage.setItem("kite-theme", value), theme);
	const page = await context.newPage();
	await widenGlassRail(page);
	await suppressMailboxTour(page);
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => {
		if (message.type() === "error") errors.push(message.text());
	});
	return { page, errors };
}

const rail = (page: Page) => page.locator('[data-glass-sheet="far"]');
const mailboxes = (page: Page) => rail(page).getByRole("group", { name: "Mailboxes", exact: true });
const mailbox = (page: Page, name: RegExp) => mailboxes(page).getByRole("button", { name });
const folderLink = (page: Page, name: string) => rail(page).getByRole("link", { name: new RegExp(`^${name}`) });
const listed = (page: Page, subject: string) => page.getByRole("main").getByText(subject, { exact: true });

async function openInbox(page: Page, query = "?inbox=glass") {
	await page.goto(`/inbox${query}`);
	await expect(listed(page, subjects.home)).toBeVisible({ timeout: 60_000 });
	// A row under the startup screen already counts as visible, and keys do nothing there.
	await waitForStartupScreen(page);
}

/**
 * The rail's texts and icons that are not in the ink their surface calls for: light on the smoked glass, dark on the
 * two light surfaces (the current folder's pill and the New email button). A classic colour left behind shows up here.
 * An element on a solid fill of its own (an avatar) only has to stand out from that.
 */
const strayInks = (page: Page) =>
	page.evaluate(() => {
		const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
		const luminance = (color: string) => {
			canvas.clearRect(0, 0, 1, 1);
			canvas.fillStyle = color;
			canvas.fillRect(0, 0, 1, 1);
			const [r, g, b] = Array.from(canvas.getImageData(0, 0, 1, 1).data.slice(0, 3), (value) => {
				const c = value / 255;
				return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
			});
			return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
		};
		const stray: string[] = [];
		let checked = 0;
		for (const zone of document.querySelectorAll('[data-glass-sheet="far"] [data-rail-ink]'))
			for (const element of [zone, ...zone.querySelectorAll("*")]) {
				const text = [...element.childNodes].some((node) => node.nodeType === 3 && node.textContent?.trim());
				if (!text && element.tagName.toLowerCase() !== "svg") continue;
				if (!element.checkVisibility() || element.closest(".sr-only")) continue;
				const onLight = element.closest('a[aria-current="page"], [data-rail-primary]');
				const { color, backgroundColor } = getComputedStyle(element);
				const value = luminance(color);
				checked++;
				canvas.clearRect(0, 0, 1, 1);
				canvas.fillStyle = backgroundColor;
				canvas.fillRect(0, 0, 1, 1);
				if (canvas.getImageData(0, 0, 1, 1).data[3] === 255) {
					const [high, low] = [value, luminance(backgroundColor)].sort((a, b) => b - a);
					if ((high! + 0.05) / (low! + 0.05) < 3) stray.push(`${element.tagName} ${color} on ${backgroundColor}`);
					continue;
				}
				if (onLight ? value > 0.2 : value < 0.4)
					stray.push(`${element.tagName} "${element.textContent?.trim().slice(0, 40)}" ${color}`);
			}
		return { stray, checked };
	});

test("folders mark the place, mailboxes filter it, and their counts are the API's", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await openInbox(page);
	await expect(rail(page)).toHaveCount(1);
	await expect(rail(page).getByRole("navigation")).toBeVisible();
	await expect(folderLink(page, "Inbox")).toHaveAttribute("aria-current", "page");
	await expect(folderLink(page, "Sent")).not.toHaveAttribute("aria-current", /.*/);

	const { counts } = (await (await user.api.get("/api/messages/counts?breakdown=inbox")).json()) as {
		counts: { mailboxes: { mailboxId: string; unread: number; folders: { inbox?: { unread: number } } }[] };
	};
	const work = counts.mailboxes.find((count) => count.mailboxId === workId)!;
	// The mailbox's Inbox unread from the per-folder breakdown, not its unread in every folder.
	expect(work.unread).toBe(3);
	expect(work.folders.inbox?.unread).toBe(2);
	await expect(mailbox(page, /Work desk/)).toContainText("2 unread in Inbox");
	await expect(mailboxes(page).locator('[aria-pressed="true"]')).toHaveCount(1);

	// Calendar and Drive are rows of their own; the other module pages are reached through the command palette.
	await expect(rail(page).getByRole("link", { name: "Drive", exact: true })).toBeVisible();
	await expect(rail(page).locator('a[href="/booking"], a[href="/finance"]')).toHaveCount(0);

	// The mailbox filters the folder on screen rather than leaving it.
	await folderLink(page, "Sent").click();
	await expect(folderLink(page, "Sent")).toHaveAttribute("aria-current", "page");
	await expect(folderLink(page, "Inbox")).not.toHaveAttribute("aria-current", /.*/);
	await mailbox(page, /Work desk/).click();
	await expect(mailbox(page, /Work desk/)).toHaveAttribute("aria-pressed", "true");
	await expect(page).toHaveURL(/\/sent$/);

	await folderLink(page, "Inbox").click();
	await expect(listed(page, subjects.work)).toBeVisible();
	await expect(listed(page, subjects.home)).toHaveCount(0);

	await mailbox(page, /^All mailboxes/).click();
	await expect(mailbox(page, /^All mailboxes/)).toHaveAttribute("aria-pressed", "true");
	await expect(listed(page, subjects.home)).toBeVisible();
	await expect(listed(page, subjects.work)).toBeVisible();

	await mailboxes(page).getByRole("button", { name: "Show in All mailboxes" }).click();
	const include = page.getByRole("checkbox", { name: `Show ${homeAddress} in All mailboxes` });
	const all = mailbox(page, /^All mailboxes/);
	const everything = await all.textContent();
	await include.click();
	await expect(listed(page, subjects.home)).toHaveCount(0);
	// A mailbox left out of the view is not counted either.
	await expect(all).not.toHaveText(everything!);
	await include.click();
	await expect(all).toHaveText(everything!);
	await expect(listed(page, subjects.home)).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(include).toHaveCount(0);
	expect(errors).toEqual([]);
	await page.context().close();
});

for (const theme of ["light", "dark"]) {
	test(`${theme}: nothing on the smoked glass is left in a classic colour`, async ({ browser }) => {
		const { page, errors } = await openPage(browser, { theme });
		// With both folding sections open, so everything the rail can show is on the glass.
		await openNavMore(page);
		await openNavFolders(page);
		await openInbox(page);
		await expect(folderLink(page, "Trash")).toBeVisible();
		await expect(rail(page).getByRole("link", { name: /^Receipts/ })).toBeVisible();
		const inks = await strayInks(page);
		expect(inks.checked).toBeGreaterThan(20);
		expect(inks.stray).toEqual([]);

		// A user folder as the current place: its colour is taken towards black on the bright pill.
		await rail(page)
			.getByRole("link", { name: /^Receipts/ })
			.click();
		await expect(rail(page).getByRole("link", { name: /^Receipts/ })).toHaveAttribute("aria-current", "page");
		await expect.poll(async () => (await strayInks(page)).stray).toEqual([]);

		// The account menu opens inside the rail but is a surface of the theme, outside the rail's inks.
		await rail(page)
			.getByRole("button", { name: /^Open account menu/ })
			.click();
		const menu = page.locator('[data-placement="sidebar"]');
		await expect(menu).toBeVisible();
		expect(await menu.evaluate((element) => !element.closest("[data-rail-ink]"))).toBe(true);
		expect(errors).toEqual([]);
		await page.context().close();
	});
}

test("opening a mailbox's unread mail lowers that mailbox's count at once", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await openInbox(page);
	const work = mailbox(page, /Work desk/);
	await expect(work).toContainText("2 unread in Inbox");
	// The two mailboxes' Inbox unread added up: the archived unread message is in neither.
	await expect(mailbox(page, /^All mailboxes/)).toContainText("3 unread in Inbox");
	await work.click();
	await expect(work).toHaveAttribute("aria-pressed", "true");
	await listed(page, subjects.work).click();
	await expect(work).toContainText("1 unread in Inbox");
	await expect(mailbox(page, /^All mailboxes/)).toContainText("2 unread in Inbox");
	expect(errors).toEqual([]);
	await page.context().close();
});

test("a short window shows the mailboxes, with Settings further down the same menu", async ({ browser }) => {
	const { page } = await openPage(browser, { width: 1024, height: 720 });
	await openInbox(page);
	for (const row of [/^All mailboxes/, /Work desk/]) await expect(mailbox(page, row)).toBeInViewport({ ratio: 1 });
	const settings = rail(page).getByRole("link", { name: "Settings", exact: true });
	await settings.scrollIntoViewIfNeeded();
	await expect(settings).toBeInViewport({ ratio: 1 });
	await expect(rail(page).getByRole("button", { name: /^Open account menu/ })).toBeInViewport({ ratio: 1 });
	await page.context().close();
});

test("reordering the rail leaves the classic sidebar's saved order alone", async ({ browser }) => {
	const { page } = await openPage(browser);
	const classic = JSON.stringify({ main: ["/drafts", "/inbox", "/starred", "/snoozed", "/sent"], more: [] });
	await page.context().addInitScript((value) => localStorage.setItem("kite:nav:layout:2", value), classic);
	await openInbox(page);
	// The rows are measured once the menu has settled.
	await waitForStartupScreen(page);
	await page.evaluate(() => document.fonts.ready.then(() => undefined));
	const from = (await folderLink(page, "Sent").boundingBox())!;
	const to = (await folderLink(page, "Inbox").boundingBox())!;
	await folderLink(page, "Sent").hover({ position: { x: 40, y: from.height / 2 } });
	await page.mouse.down();
	// A press held still for a moment picks the link up; only then may the pointer move.
	const ghost = page.locator(".cursor-grabbing");
	await expect(ghost).toHaveCount(1);
	// Release only once the blue line marks the place above Inbox: it follows the pointer a render later.
	const line = page.locator("div[aria-hidden].pointer-events-none.fixed.bg-blue-600");
	await expect(async () => {
		await page.mouse.move(from.x + 40, to.y + 6);
		await page.mouse.move(from.x + 40, to.y + 4);
		const mark = await line.boundingBox({ timeout: 500 });
		const row = await folderLink(page, "Inbox").boundingBox();
		expect(Math.abs(mark!.y + 1 - row!.y)).toBeLessThanOrEqual(1);
	}).toPass();
	await page.mouse.up();
	const saved = () =>
		page.evaluate(() => [localStorage.getItem("kite:nav:layout:2"), localStorage.getItem("kite:nav:layout:rail:2")]);
	await expect.poll(async () => JSON.parse((await saved())[1] ?? "{}").main?.[0]).toBe("/sent");
	expect((await saved())[0]).toBe(classic);
	await page.context().close();
});

test("a message that takes the list's place still leaves a way to the drawer", async ({ browser }) => {
	const drawerWorks = async (page: Page) => {
		const menu = page.getByRole("button", { name: "Open menu", exact: true }).filter({ visible: true });
		await expect(menu).toHaveCount(1);
		await menu.focus();
		await page.keyboard.press("Enter");
		const drawer = page.getByRole("dialog", { name: "Menu" });
		await expect(drawer).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(drawer).toHaveCount(0);
		await expect(menu).toBeFocused();
	};

	const crashes: string[] = [];
	const narrow = await openPage(browser, { width: 800 });
	narrow.page.on("pageerror", (error) => crashes.push(error.message));
	await openInbox(narrow.page);
	await listed(narrow.page, subjects.home).click();
	await expect(narrow.page.getByRole("button", { name: "Back to Inbox" })).toBeVisible();
	await drawerWorks(narrow.page);
	// Choosing a mailbox there closes the message, and its button with it: focus goes to the list's.
	// The next page is held back until the drawer has closed, so the reader's button is still there to take focus back.
	const menu = narrow.page.getByRole("button", { name: "Open menu", exact: true }).filter({ visible: true });
	await menu.click();
	await narrow.page.route(
		(url) => url.pathname.startsWith("/inbox"),
		async (route) => {
			await new Promise((resolve) => setTimeout(resolve, 1500));
			await route.continue();
		},
	);
	await mailbox(narrow.page, /Work desk/).click();
	await expect(listed(narrow.page, subjects.work)).toBeVisible();
	await expect(narrow.page.getByRole("button", { name: "Back to Inbox" })).toHaveCount(0);
	await expect(menu).toBeFocused();
	await narrow.page.context().close();

	// A touch tablet keeps the list beside the message: the list carries the button, and once hidden the reader does.
	const tablet = await openPage(browser, { width: 900, phone: true });
	tablet.page.on("pageerror", (error) => crashes.push(error.message));
	await openInbox(tablet.page);
	await listed(tablet.page, subjects.home).click();
	await expect(tablet.page.getByRole("button", { name: "Hide email list" })).toBeVisible();
	await drawerWorks(tablet.page);
	await tablet.page.getByRole("button", { name: "Hide email list" }).click();
	await expect(tablet.page.getByRole("button", { name: "Show email list" })).toBeVisible();
	await drawerWorks(tablet.page);
	await tablet.page.context().close();
	expect(crashes).toEqual([]);
});

test("under 1200px the rail is 220px until someone sets a width, and that width stands, the default's too", async ({
	browser,
}) => {
	const { page, errors } = await openPage(browser, { width: 1100 });
	const panel = page.locator("#kite-sidebar-panel");
	const width = async () => Math.round((await panel.boundingBox())!.width);
	const stored = () => page.evaluate(() => localStorage.getItem("kite-column-width:sidebar"));
	await openInbox(page);
	await expect.poll(width).toBe(220);
	// The design's own width is not written down, so a wider window gets the ordinary one.
	await page.setViewportSize({ width: 1400, height: 900 });
	await expect.poll(width).toBe(260);
	await page.setViewportSize({ width: 1100, height: 900 });
	await expect.poll(width).toBe(220);
	expect(await stored()).not.toBe("220");

	await waitForStartupScreen(page);
	const handle = (await page.getByRole("separator", { name: "Resize left menu" }).boundingBox())!;
	const [x, y] = [handle.x + handle.width / 2, handle.y + handle.height / 2];
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.mouse.move(x + 40, y, { steps: 8 });
	await page.mouse.up();
	await expect.poll(stored).toBe("260");
	await expect.poll(width).toBe(260);
	await page.reload();
	await expect(listed(page, subjects.home)).toBeVisible();
	await expect.poll(width).toBe(260);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the rail is walked by Tab in the order it is read, with a ring that shows on the glass", async ({ browser }) => {
	const { page } = await openPage(browser);
	await openInbox(page);
	const compose = rail(page).getByRole("button", { name: "Compose new email", exact: true });
	await compose.focus();
	await page.keyboard.press("Tab");
	await expect(folderLink(page, "Inbox")).toBeFocused();
	await expect(folderLink(page, "Inbox")).toHaveCSS("outline-style", "solid");
	await expect(folderLink(page, "Inbox")).toHaveCSS("outline-width", "2px");
	await page.keyboard.press("Shift+Tab");
	await expect(compose).toBeFocused();
	await expect(compose).toHaveCSS("outline-style", "solid");

	const work = mailbox(page, /Work desk/);
	await work.focus();
	await page.keyboard.press("Enter");
	await expect(work).toHaveAttribute("aria-pressed", "true");
	await page.context().close();
});

test("what the rail opens lies above its drawer, or takes its place", async ({ browser }) => {
	for (const { width, phone } of [
		{ width: 900, phone: false },
		{ width: 390, phone: true },
	]) {
		const { page, errors } = await openPage(browser, { width, height: 844, phone });
		// Without shortcuts the command palette has no key, and the rail's "More" offers the assistant.
		await turnShortcutsOff(page);
		await openNavMore(page);
		await openInbox(page);
		const menu = page.getByRole("button", { name: "Open menu", exact: true }).filter({ visible: true });
		const drawer = page.getByRole("dialog", { name: "Menu" });

		// The new folder dialog belongs to the drawer, so the drawer stays and the dialog is above it.
		await menu.click();
		await drawer.getByRole("button", { name: "Create folder", exact: true }).click();
		const create = page.getByRole("dialog", { name: "Create folder" });
		const name = create.getByRole("textbox").first();
		await name.click();
		await name.fill("Not kept");
		await create.getByRole("button", { name: "Create folder", exact: true }).click({ trial: true });
		await page.keyboard.press("Escape");
		await expect(create).toHaveCount(0);
		await expect(drawer).toBeVisible();

		// The assistant takes the drawer's place.
		await drawer.getByRole("button", { name: "Open email assistant" }).click();
		await expect(drawer).toHaveCount(0);
		const assistant = page.getByRole("region", { name: "Email assistant" });
		await assistant.getByRole("button", { name: "Close assistant" }).click();
		await expect(assistant).toHaveCount(0);

		expect(errors).toEqual([]);
		await page.context().close();
	}
});

test("the menu collapses to its strip, where every item keeps its word and its count", async ({ browser }) => {
	// The tests above read what was delivered, so one more makes sure the Inbox has a count.
	await deliverInbound(user.api, { from: "sender@outside.test", to: homeAddress, subject: `${subjects.home} again` });
	for (const theme of ["light", "dark"]) {
		const { page, errors } = await openPage(browser, { theme });
		await openInbox(page);
		await page.getByRole("button", { name: "Collapse menu", exact: true }).click();
		await expect.poll(async () => Math.round((await rail(page).boundingBox())!.width)).toBeLessThanOrEqual(80);
		for (const name of ["Inbox", "Starred", "Snoozed", "Sent", "Drafts", "Calendar", "Drive", "Settings"]) {
			const word = rail(page).locator(".rail-strip-label").getByText(name, { exact: true });
			await expect(word).toBeVisible();
			expect(await word.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
		}
		await expect(folderLink(page, "Inbox").locator(".rail-strip-count")).toHaveText(/^\d+$/);
		expect((await strayInks(page)).stray).toEqual([]);
		await page.getByRole("button", { name: "Expand menu", exact: true }).click();
		await expect(mailbox(page, /Work desk/)).toBeVisible();
		expect(errors).toEqual([]);
		await page.context().close();
	}
});

test("below 1024px the rail is a drawer that opens and closes by keyboard", async ({ browser }) => {
	const { page, errors } = await openPage(browser, { width: 900 });
	await turnShortcutsOff(page);
	await openNavMore(page);
	await openInbox(page);
	await expect(rail(page)).toHaveCount(0);
	const menu = page.getByRole("button", { name: "Open menu", exact: true }).filter({ visible: true });
	const drawer = page.getByRole("dialog", { name: "Menu" });
	await expect(menu).toHaveCount(1);
	// New message is in the rail, so the list's header offers it while the rail is away.
	await expect(page.getByRole("button", { name: "Compose new email", exact: true })).toBeVisible();

	await menu.focus();
	await page.keyboard.press("Enter");
	await expect(drawer).toBeVisible();
	await expect(drawer.locator('[data-glass-sheet="far"]')).toHaveCount(1);
	await expect.poll(() => drawer.evaluate((element) => element.contains(document.activeElement))).toBe(true);
	await page.keyboard.press("Escape");
	await expect(drawer).toHaveCount(0);
	await expect(menu).toBeFocused();

	await page.keyboard.press("Enter");
	await drawer.getByRole("button", { name: "Close menu" }).click();
	await expect(drawer).toHaveCount(0);

	// The scrim beside the drawer closes it too.
	await menu.click();
	await expect(drawer).toBeVisible();
	await page.mouse.click(880, 450);
	await expect(drawer).toHaveCount(0);

	await menu.click();
	await mailbox(page, /Work desk/).click();
	await expect(drawer).toHaveCount(0);
	await expect(listed(page, subjects.work)).toBeVisible();
	await expect(listed(page, subjects.home)).toHaveCount(0);

	// Every mail view keeps the way to the drawer in its header.
	for (const path of ["/starred", "/snoozed", "/sent", "/drafts", "/archived", "/spam", "/trash"]) {
		await page.goto(path);
		await expect(menu).toHaveCount(1);
		await expect(page.getByRole("button", { name: "Compose new email", exact: true })).toBeVisible();
	}

	// The drawer is modal, so it closes for the assistant it opens.
	await menu.click();
	await drawer.getByRole("button", { name: "Open email assistant" }).click();
	await expect(drawer).toHaveCount(0);
	const assistant = page.getByRole("region", { name: "Email assistant" });
	await assistant.getByRole("button", { name: "Close assistant" }).click();
	await expect(assistant).toHaveCount(0);

	// A page outside the mail views keeps the drawer, opened from the frame's own header, which has New message too.
	await menu.click();
	await drawer.getByRole("link", { name: "Calendar", exact: true }).click();
	await expect(page).toHaveURL(/\/calendar/);
	await expect(menu).toHaveCount(1);
	await expect(rail(page)).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Compose new email", exact: true })).toBeVisible();
	await menu.click();
	await drawer
		.getByRole("link", { name: /^Inbox/ })
		.first()
		.click();
	await expect(page).toHaveURL(/\/inbox/);
	await expect(menu).toHaveCount(1);
	await expect(rail(page)).toHaveCount(0);

	// Wide again: the rail is beside the list.
	await page.setViewportSize({ width: 1280, height: 900 });
	await expect(rail(page)).toHaveCount(1);
	await expect(menu).toHaveCount(0);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("on a phone the same drawer has touch-sized rows, and a wide setting goes under its text", async ({ browser }) => {
	const { page, errors } = await openPage(browser, { width: 390, height: 844, phone: true });
	await openInbox(page);
	await page.getByRole("button", { name: "Open menu", exact: true }).filter({ visible: true }).click();
	const drawer = page.getByRole("dialog", { name: "Menu" });
	await expect(drawer.locator('[data-glass-sheet="far"]')).toHaveCount(1);
	const row = await mailbox(page, /Work desk/).boundingBox();
	expect(row!.height).toBeGreaterThanOrEqual(44);
	await page.keyboard.press("Escape");
	await expect(drawer).toHaveCount(0);

	await page.goto("/settings/appearance");
	const select = page.getByRole("combobox", { name: "Animate the sky" });
	await expect(select).toBeVisible({ timeout: 60_000 });
	const text = (await page.getByText(/^The drifting sky and kite/).boundingBox())!;
	const control = (await select.boundingBox())!;
	expect(text.width).toBeGreaterThanOrEqual(190);
	expect(control.y).toBeGreaterThanOrEqual(text.y + text.height);
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the classic design keeps its sidebar, beside the list on a narrow window too", async ({ browser }) => {
	const { page } = await openPage(browser, { width: 900 });
	await openInbox(page, "?inbox=classic");
	await expect(page.locator("[data-glass-sheet]")).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Compose new email", exact: true })).toBeVisible();
	await expect(page.getByRole("button", { name: "Open menu", exact: true }).filter({ visible: true })).toHaveCount(0);
	await expect(page.getByRole("group", { name: "Mailboxes", exact: true })).toHaveCount(0);
	await page.context().close();
});

test("in a short window every menu item scrolls clear of the bottom fade", async ({ browser }) => {
	for (const name of ["Fade one", "Fade two", "Fade three", "Fade four", "Fade five", "Fade six"]) {
		const folder = await user.api.post("/api/folders", { data: { mailboxId: user.mailboxId, name } });
		expect(folder.ok(), await folder.text()).toBe(true);
	}
	const { page } = await openPage(browser, { width: 1440, height: 700 });
	await openNavMore(page);
	await openNavFolders(page);
	await openInbox(page);
	const scroller = rail(page).locator("[data-rail-scroll]");
	await expect(folderLink(page, "Fade six")).toBeAttached();
	// There is more below, which the fade says.
	await expect(scroller).toHaveCSS("mask-image", /linear-gradient/);

	// The fade is 12px high. An item reached with the keyboard stops above it while the menu goes on.
	const fade = 12;
	const hidden: string[] = [];
	let reached = 0;
	await scroller.locator("a, button").first().focus();
	for (let step = 0; step < 60; step++) {
		const found = await scroller.evaluate((element) => {
			const active = document.activeElement;
			if (!active || !element.contains(active)) return null;
			const box = element.getBoundingClientRect();
			return {
				name: (active.getAttribute("aria-label") ?? active.textContent ?? "").trim(),
				below: element.scrollHeight - element.clientHeight - element.scrollTop,
				clearance: box.bottom - active.getBoundingClientRect().bottom,
			};
		});
		if (!found) break;
		reached++;
		if (found.below > 1 && found.clearance < fade - 1) hidden.push(`${found.name}: ${found.clearance}`);
		await page.keyboard.press("Tab");
	}
	expect(reached).toBeGreaterThan(15);
	expect(hidden).toEqual([]);

	// At the end of the scroll the last item is whole, above where the fade was, and takes a click.
	await scroller.evaluate((element) => element.scrollTo(0, element.scrollHeight));
	await expect(scroller).not.toHaveCSS("mask-image", /black calc|rgb\(0, 0, 0\) calc/);
	const settings = rail(page).getByRole("link", { name: "Settings", exact: true });
	const [end, last] = await Promise.all([scroller.boundingBox(), settings.boundingBox()]);
	expect(end!.y + end!.height - (last!.y + last!.height)).toBeGreaterThanOrEqual(fade - 1);
	await settings.click();
	await expect(page).toHaveURL(/\/settings\/account$/);
	await page.context().close();
});
