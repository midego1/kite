import { expect, test, type APIRequestContext, type Browser, type Locator, type Page } from "@playwright/test";
import { createSignedInAccount } from "./support/auto-read";
import { STORAGE_STATE } from "./support/constants";
import { apiContext, askOneByOne, deliverInbound, suppressMailboxTour, uniqueToken } from "./support/helpers";
import { openNavFolders } from "./support/nav";
import { turnScreenerOff } from "./support/screener";
import { chooseOption, expectSelectValue } from "./support/select";

// The glass design's mailbox tabs, with everything that moved to make room for them: the narrow strip and its More
// panel, the lines per email setting, conversations that start with the oldest message, and the attachment's menu.

test.describe.configure({ mode: "serial" });

type Mailbox = { id: string; localPart: string; hostname: string; displayName: string | null };

let admin: APIRequestContext;
let user: Awaited<ReturnType<typeof createSignedInAccount>>;
let storageState: Awaited<ReturnType<APIRequestContext["storageState"]>>;
let token: string;
let domainId: string;
let mailboxes: Mailbox[];
let folderId: string;
const ids = new Map<string, string>();

const LONG_NAME = "Planning and permits for the harbour office";
const subject = (name: string) => `${token} ${name}`;
const nameOf = (mailbox: Mailbox) => mailbox.displayName ?? mailbox.localPart;
const addressOf = (mailbox: Mailbox) => `${mailbox.localPart}@${mailbox.hostname}`;
const byName = (name: string) => mailboxes.find((mailbox) => nameOf(mailbox) === name)!;

async function addMailbox(localPart: string, displayName: string): Promise<string> {
	const created = await admin.post("/api/mailboxes", {
		data: { domainId, localPart, displayName, ownerUserId: user.id },
	});
	expect(created.ok(), await created.text()).toBe(true);
	return ((await created.json()) as { id: string }).id;
}

async function loadMailboxes() {
	mailboxes = ((await (await user.api.get("/api/mailboxes")).json()) as { mailboxes: Mailbox[] }).mailboxes;
}

async function saveLayout(layout: Record<string, string>) {
	const saved = await user.api.patch("/api/settings/layout", { data: { layout } });
	expect(saved.ok(), await saved.text()).toBe(true);
}

test.beforeAll(async () => {
	test.setTimeout(300_000);
	token = uniqueToken("tabs");
	admin = await apiContext(STORAGE_STATE);
	user = await createSignedInAccount(admin, `mt${token.slice(-8)}`);
	domainId = ((await (await admin.get("/api/domains")).json()) as { domains: { id: string }[] }).domains[0]!.id;
	for (const [localPart, displayName] of [
		["sales", "Sales"],
		["harbour", LONG_NAME],
	] as const)
		await turnScreenerOff(user.api, await addMailbox(`${localPart}${token}`, displayName));
	await loadMailboxes();
	const home = mailboxes.find((mailbox) => mailbox.id === user.mailboxId)!;
	const sales = byName("Sales");
	const mail: [string, Mailbox, Partial<Parameters<typeof deliverInbound>[1]>][] = [
		["home", home, {}],
		["quote", sales, { attachments: [{ filename: "quote.pdf", contentType: "application/pdf", content: "%PDF-1.7" }] }],
		["thread", sales, { messageId: `<first-${token}@outside.test>`, text: "The first of three." }],
		["second", sales, { subject: `Re: ${subject("thread")}`, inReplyTo: `<first-${token}@outside.test>` }],
		["third", sales, { subject: `Re: ${subject("thread")}`, inReplyTo: `<first-${token}@outside.test>` }],
	];
	for (const [name, to, extra] of mail) {
		const stored = await deliverInbound(user.api, {
			from: `"Outside Sender" <sender@outside.test>`,
			to: addressOf(to),
			subject: subject(name),
			text: `Text of ${name}, which is long enough to say something about it in the list.`,
			...extra,
		});
		ids.set(name, stored.id);
	}
	const folder = await user.api.post("/api/folders", { data: { mailboxId: sales.id, name: "Receipts" } });
	expect(folder.ok(), await folder.text()).toBe(true);
	folderId = ((await folder.json()) as { id: string }).id;
	await saveLayout({ inboxDesign: "glass", inboxView: "list" });
	storageState = await user.api.storageState();
});

test.afterAll(async () => {
	await user?.api.dispose();
	await admin?.dispose();
});

async function openPage(
	browser: Browser,
	{ width = 1440, height = 900, phone = false, storage = {} as Record<string, string> } = {},
): Promise<{ page: Page; errors: string[] }> {
	const context = await browser.newContext({
		storageState,
		viewport: { width, height },
		...(phone ? { isMobile: true, hasTouch: true } : {}),
	});
	await context.addInitScript((values) => {
		// Once: a choice made on the page then outlives a reload, as it does for a person.
		if (localStorage.getItem("e2e-storage")) return;
		// A new browser starts on one mailbox, so the All mailboxes view is chosen here.
		const start = { "kite-inbox-design": "glass", "kite-all-mailboxes": "true", "e2e-storage": "set" };
		for (const [key, value] of Object.entries({ ...start, ...values })) localStorage.setItem(key, value);
	}, storage);
	const page = await context.newPage();
	await suppressMailboxTour(page);
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => {
		if (message.type() === "error") errors.push(message.text());
	});
	return { page, errors };
}

const tabs = (page: Page) => page.getByRole("tablist", { name: "Mailboxes" });
const tab = (page: Page, name: string) => tabs(page).getByRole("tab", { name: new RegExp(`^${name}`) });
const allTab = (page: Page) => tab(page, "All mailboxes");
const list = (page: Page) => page.getByRole("list", { name: "Inbox", exact: true });
const row = (page: Page, name: string) => list(page).locator("[data-message-row]", { hasText: subject(name) });
const strip = (page: Page) => page.locator('[data-glass-sheet="far"]');
const boxOf = async (locator: Locator) => (await locator.boundingBox())!;

async function openInbox(page: Page, shown = "home") {
	await page.goto("/inbox");
	await expect(row(page, shown)).toBeVisible({ timeout: 60_000 });
	await expect(tabs(page)).toBeVisible();
}

test("each mailbox is a tab with its count, and choosing one lists its mail", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await openInbox(page);
	await expect(tabs(page).getByRole("tab")).toHaveCount(4);
	await expect(allTab(page)).toHaveAttribute("aria-selected", "true");
	// The tab says the address its name stands for, and what the folder holds there.
	const sales = addressOf(byName("Sales"));
	await expect(tab(page, "Sales")).toHaveAccessibleName(`Sales, ${sales}, 4 unread`);
	await expect(allTab(page)).toHaveAccessibleName("All mailboxes, 5 unread");
	await expect(tab(page, LONG_NAME)).toHaveAccessibleName(/, All read$/);
	const panel = page.getByRole("tabpanel");
	await expect(panel).toHaveAccessibleName(/^All mailboxes/);

	await tab(page, "Sales").click();
	await expect(tab(page, "Sales")).toHaveAttribute("aria-selected", "true");
	await expect(allTab(page)).toHaveAttribute("aria-selected", "false");
	await expect(panel).toHaveAccessibleName(/^Sales/);
	await expect(row(page, "quote")).toBeVisible();
	await expect(row(page, "home")).toHaveCount(0);
	await expect(page).toHaveURL(/\/inbox$/);

	// The folder stays when the mailbox changes, and a user folder belongs to one mailbox, so its tabs lead to the Inbox.
	await page.goto("/sent");
	await expect(tab(page, "Sales")).toHaveAttribute("aria-selected", "true");
	await allTab(page).click();
	await expect(allTab(page)).toHaveAttribute("aria-selected", "true");
	await expect(page).toHaveURL(/\/sent$/);
	await page.goto(`/folders/${folderId}`);
	await allTab(page).click();
	await expect(page).toHaveURL(/\/inbox$/);
	await expect(row(page, "home")).toBeVisible();
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the tabs are one Tab stop: the arrows, Home and End move the focus, and Enter chooses", async ({ browser }) => {
	const { page } = await openPage(browser);
	await openInbox(page);
	const asked: string[] = [];
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (url.pathname === "/api/messages") asked.push(url.search);
	});
	await expect(tabs(page).locator('[role="tab"][tabindex="0"]')).toHaveCount(1);
	await allTab(page).focus();
	await page.keyboard.press("ArrowRight");
	await page.keyboard.press("End");
	await expect(tabs(page).getByRole("tab").last()).toBeFocused();
	// Past the last one it starts again.
	await page.keyboard.press("ArrowRight");
	await expect(allTab(page)).toBeFocused();
	await page.keyboard.press("End");
	await page.keyboard.press("Home");
	await expect(allTab(page)).toBeFocused();
	// Moving the focus chooses nothing, so it asks for no mail.
	await expect(allTab(page)).toHaveAttribute("aria-selected", "true");
	expect(asked).toEqual([]);

	await tab(page, "Sales").focus();
	await page.keyboard.press("Enter");
	await expect(tab(page, "Sales")).toHaveAttribute("aria-selected", "true");
	await expect(tab(page, "Sales")).toBeFocused();
	await expect(row(page, "home")).toHaveCount(0);
	await page.context().close();
});

test("with one mailbox chosen the first list waits for no counts, and nothing moves when they arrive", async ({
	browser,
}) => {
	const { page, errors } = await openPage(browser);
	// The app icon's badge asks for every mailbox's counts as soon as the page starts, and the tabs then share its
	// answer. Without a badge the tabs are the only ones to ask.
	await page.addInitScript(() => Reflect.deleteProperty(Navigator.prototype, "setAppBadge"));
	await openInbox(page);
	await tab(page, "Sales").click();
	await expect(row(page, "quote")).toBeVisible();

	await askOneByOne(page);
	const order: string[] = [];
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	page.on("response", (response) => {
		if (new URL(response.url()).pathname === "/api/messages") order.push("list answered");
	});
	await page.route(
		(url) => url.pathname === "/api/messages/counts",
		async (route) => {
			// Every mailbox's numbers, for the tabs alone; the chosen mailbox's own are the page's as ever.
			if (!new URL(route.request().url()).searchParams.has("mailboxId")) order.push("tab counts asked");
			await held;
			await route.continue();
		},
	);
	await page.reload();
	await expect(row(page, "quote")).toBeVisible({ timeout: 60_000 });
	await expect.poll(() => order).toContain("tab counts asked");
	expect(order[0]).toBe("list answered");

	await page.evaluate(() => document.fonts.ready.then(() => undefined));
	await expect(tab(page, "Sales")).toHaveAttribute("aria-selected", "true");
	await expect(tab(page, "Sales").locator(".glass-tab-count")).toHaveText("");
	const places = () =>
		page
			.locator('[data-mailbox-tabs] [role="tab"], [data-message-row]')
			.evaluateAll((elements) =>
				elements.map((element) => element.getBoundingClientRect()).map((box) => [box.left, box.top, box.width]),
			);
	const before = await places();
	release();
	await expect(tab(page, "Sales").locator(".glass-tab-count")).toHaveText("4 unread");
	expect(await places()).toEqual(before);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("an account with one mailbox has no tabs", async ({ browser }) => {
	const { page } = await openPage(browser);
	await askOneByOne(page);
	await page.route("**/api/mailboxes", async (route) => {
		const response = await route.fetch();
		const body = (await response.json()) as { mailboxes: Mailbox[] };
		await route.fulfill({ response, json: { ...body, mailboxes: [body.mailboxes[0]] } });
	});
	await page.goto("/inbox");
	await expect(page.locator(".glass-head-title")).toHaveText("Inbox", { timeout: 60_000 });
	await expect(list(page).locator("[data-message-row]").first()).toBeVisible();
	await expect(tabs(page)).toHaveCount(0);
	await expect(page.locator(".glass-tabs")).toHaveCount(0);
	await expect(page.getByRole("tabpanel")).toHaveCount(0);
	await page.context().close();
});

test("the narrow strip names its places, and More holds the folders and the mailboxes", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await openNavFolders(page);
	// The strip is the first thing drawn: a wide menu before it would lay the whole page out twice.
	await page.addInitScript(() => {
		new MutationObserver((records) => {
			if (records.some((record) => record.oldValue === "full"))
				document.documentElement.setAttribute("data-e2e-wide-menu", "");
		}).observe(document, { subtree: true, attributeFilter: ["data-rail"], attributeOldValue: true });
	});
	await openInbox(page);
	await expect(page.locator("html")).not.toHaveAttribute("data-e2e-wide-menu");
	expect((await boxOf(strip(page))).width).toBeLessThan(100);
	const inbox = strip(page).getByRole("link", { name: /^Inbox/ });
	await expect(inbox).toHaveAttribute("aria-current", "page");
	await expect(inbox.getByText("Inbox", { exact: true })).toBeVisible();
	const more = strip(page).getByRole("button", { name: "More", exact: true });
	await more.click();
	const panel = page.getByRole("dialog", { name: "More" });
	for (const name of [/^Archived/, /^Spam/, /^Trash/]) await expect(panel.getByRole("link", { name })).toBeVisible();
	await expect(panel.getByRole("button", { name: /^Sales/ })).toHaveAttribute("aria-pressed", "false");
	await page.keyboard.press("Escape");
	await expect(panel).toHaveCount(0);
	await expect(more).toBeFocused();

	await more.click();
	await panel.getByRole("link", { name: /^Receipts/ }).click();
	await expect(page).toHaveURL(new RegExp(`/folders/${folderId}$`));
	await expect(panel).toHaveCount(0);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the lines per email are chosen in Settings", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	const setting = page.getByRole("combobox", { name: "Lines per email" });
	const heights: number[] = [];
	for (const [label, value] of [
		["Two lines", "compact"],
		["Three lines", "comfortable"],
	] as const) {
		await page.goto("/settings/appearance");
		await chooseOption(setting, label);
		await expectSelectValue(setting, value);
		await openInbox(page);
		await expect(page.getByRole("tabpanel")).toHaveAttribute("data-density", value);
		const first = row(page, "home");
		const top = async (part: string) => Math.round((await boxOf(first.locator(part))).y);
		const lines = new Set([
			await top(".glass-row-from"),
			await top(".glass-row-subject"),
			await top(".glass-row-preview"),
		]);
		// Two lines put the start of the text beside the subject, three give it a line of its own.
		if (value === "comfortable") expect(lines.size).toBe(3);
		heights.push((await boxOf(first)).height);
	}
	expect(heights[1]).toBeGreaterThan(heights[0]! + 10);
	await saveLayout({ density: "default" });
	expect(errors).toEqual([]);
	await page.context().close();
});

test("a conversation starts with its oldest message, unless someone chose the other order", async ({ browser }) => {
	const order = (page: Page) =>
		page
			.locator("[data-reader-scroll] article[data-message-id]")
			.evaluateAll((articles) => articles.map((article) => article.getAttribute("data-message-id")));
	const oldestFirst = ["thread", "second", "third"].map((name) => ids.get(name)!);
	const { page, errors } = await openPage(browser);
	await page.goto(`/inbox/${ids.get("third")}`);
	await expect.poll(() => order(page), { timeout: 60_000 }).toEqual(oldestFirst);
	// The message asked for is on screen, below the folded ones.
	await expect(page.locator(`article[data-message-id="${ids.get("third")}"]`)).toBeInViewport();

	await page.goto("/settings/inbox");
	const setting = page.getByRole("switch", { name: "Sort latest messages first" });
	await expect(setting).not.toBeChecked();
	await setting.click();
	await page.goto(`/inbox/${ids.get("third")}`);
	await expect.poll(() => order(page), { timeout: 60_000 }).toEqual([...oldestFirst].reverse());
	expect(errors).toEqual([]);
	await page.context().close();

	// Without a choice the classic design keeps its own order.
	await saveLayout({ inboxDesign: "classic" });
	const classic = await openPage(browser, { storage: { "kite-inbox-design": "classic" } });
	await classic.page.goto(`/inbox/${ids.get("third")}`);
	await expect.poll(() => order(classic.page), { timeout: 60_000 }).toEqual([...oldestFirst].reverse());
	await classic.page.context().close();
	await saveLayout({ inboxDesign: "glass" });
});

test("an attachment's menu shows under the pointer, with the focus in it, and always on a touch screen", async ({
	browser,
}) => {
	const { page, errors } = await openPage(browser);
	const menu = (on: Page) => on.getByRole("button", { name: "More actions for quote.pdf" });
	await page.goto(`/inbox/${ids.get("quote")}`);
	await expect(menu(page)).toBeAttached({ timeout: 60_000 });
	await expect(menu(page)).toHaveCSS("opacity", "0");
	await page.locator("[data-attachment-chip]").hover();
	await expect(menu(page)).toHaveCSS("opacity", "1");
	await page.mouse.move(5, 5);
	await expect(menu(page)).toHaveCSS("opacity", "0");
	await menu(page).focus();
	await expect(menu(page)).toHaveCSS("opacity", "1");
	await page.keyboard.press("Enter");
	await expect(page.getByRole("dialog", { name: "Actions for quote.pdf" })).toBeVisible();
	expect(errors).toEqual([]);
	await page.context().close();

	const phone = await openPage(browser, { width: 390, height: 844, phone: true });
	await phone.page.goto(`/inbox/${ids.get("quote")}`);
	await expect(menu(phone.page)).toBeVisible({ timeout: 60_000 });
	await expect(menu(phone.page)).toHaveCSS("opacity", "1");
	// A message on its own has its star beside the time; in a conversation it is in the message's own menu there.
	const open = phone.page.locator("article[data-message-id]").last();
	await expect(open.getByRole("button", { name: "Star", exact: true })).toBeVisible();
	await phone.page.goto(`/inbox/${ids.get("third")}`);
	await expect(phone.page.locator("article[data-message-id]")).toHaveCount(3, { timeout: 60_000 });
	await expect(open.getByRole("button", { name: "Star", exact: true })).toHaveCount(0);
	await open.getByRole("button", { name: "More actions", exact: true }).click();
	await open.getByRole("button", { name: "Star", exact: true }).click();
	await expect(open.getByRole("button", { name: "Remove star", exact: true })).toBeVisible();
	await open.getByRole("button", { name: "Remove star", exact: true }).click();
	await expect(open.getByRole("button", { name: "Remove star", exact: true })).toHaveCount(0);
	await phone.page.context().close();
});

// Last, since the account has many more mailboxes from here on.
test("with a dozen mailboxes the tabs scroll, and every one is in the menu beside them", async ({ browser }) => {
	test.setTimeout(240_000);
	for (let n = 1; n <= 10; n++) await addMailbox(`desk${n}${token}`, `Desk number ${n}`);
	await loadMailboxes();
	expect(mailboxes).toHaveLength(13);
	for (const direction of ["ltr", "rtl"]) {
		const { page, errors } = await openPage(browser, {
			storage: { "kite-interface-direction": direction, "kite-layout-sync": "off" },
		});
		await openInbox(page);
		const bar = page.locator(".glass-tabs");
		const last = tabs(page).getByRole("tab").last();
		await expect(bar).toHaveAttribute("data-overflowing", "true");
		await expect(last).not.toBeInViewport({ ratio: 0.5 });
		const height = (await boxOf(bar)).height;

		// The keyboard brings the last tab into view, one press on from the first.
		await allTab(page).focus();
		await page.keyboard.press(direction === "rtl" ? "ArrowRight" : "ArrowLeft");
		await expect(last).toBeFocused();
		await expect(last).toBeInViewport({ ratio: 0.99 });
		// It is not under the menu's button either.
		const button = page.getByRole("button", { name: "Show all mailboxes" });
		const [tabBox, buttonBox] = [await boxOf(last), await boxOf(button)];
		if (direction === "ltr") expect(tabBox.x + tabBox.width).toBeLessThanOrEqual(buttonBox.x + 1);
		else expect(tabBox.x).toBeGreaterThanOrEqual(buttonBox.x + buttonBox.width - 1);

		await button.click();
		const menu = page.getByRole("menu");
		await expect(menu.getByRole("menuitemradio")).toHaveCount(14);
		for (const mailbox of mailboxes) await expect(menu.getByText(addressOf(mailbox), { exact: true })).toBeAttached();
		await expect(menu.getByRole("menuitemradio", { checked: true })).toHaveText(/^All mailboxes/);
		const middle = mailboxes[7]!;
		await menu.getByRole("menuitemradio", { name: new RegExp(addressOf(middle)) }).click();
		const chosen = page.locator(`#kite-mailbox-tab-${middle.id}`);
		await expect(chosen).toHaveAttribute("aria-selected", "true");
		await expect(chosen).toBeInViewport({ ratio: 0.99 });
		expect((await boxOf(bar)).height).toBe(height);
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
		expect(errors).toEqual([]);
		await page.context().close();
	}
});
