import { expect, test, type APIRequestContext, type Browser, type Locator, type Page } from "@playwright/test";
import { createSignedInAccount } from "./support/auto-read";
import { STORAGE_STATE } from "./support/constants";
import {
	apiContext,
	askOneByOne,
	buildMime,
	deliverInbound,
	postInbound,
	suppressMailboxTour,
	uniqueToken,
	waitForStartupScreen,
} from "./support/helpers";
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
	// Under the startup screen the keys do nothing.
	await waitForStartupScreen(page);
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

	// The folder stays when the mailbox changes.
	await page.goto("/sent");
	await expect(tab(page, "Sales")).toHaveAttribute("aria-selected", "true");
	await allTab(page).click();
	await expect(allTab(page)).toHaveAttribute("aria-selected", "true");
	await expect(page).toHaveURL(/\/sent$/);
	expect(errors).toEqual([]);
	await page.context().close();
});

// Its mail is one mailbox's, whichever was chosen last, so a chosen tab and Inbox counts over it would be untrue.
test("a user's own folder belongs to one mailbox, so it has no tabs", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	const move = (action: string, to?: string) =>
		user.api.post("/api/messages/bulk", { data: { messageIds: [ids.get("quote")], action, folderId: to } });
	expect((await move("folder", folderId)).ok()).toBe(true);
	await openInbox(page);
	await page.goto(`/folders/${folderId}`);
	const mail = page.locator("[data-message-row]", { hasText: subject("quote") });
	await expect(mail).toBeVisible({ timeout: 60_000 });
	const noTabs = async () => {
		await expect(page.locator(".glass-head-title")).toBeVisible({ timeout: 60_000 });
		await expect(page.locator(".glass-tabs")).toHaveCount(0);
		await expect(page.getByRole("tabpanel")).toHaveCount(0);
	};
	await noTabs();
	// The folder's name stands over the list, and each row names the mailbox it really is in.
	await expect(page.locator(".glass-head-title")).toHaveText("Receipts");
	await expect(mail.getByTestId("message-mailbox-label")).toHaveText(/Sales/);

	// Nor with another mailbox chosen than the folder's; back in the Inbox that one is still the chosen tab.
	const inbox = strip(page).getByRole("link", { name: /^Inbox/ });
	await inbox.click();
	await tab(page, LONG_NAME).click();
	await expect(tab(page, LONG_NAME)).toHaveAttribute("aria-selected", "true");
	await page.goto(`/folders/${folderId}`);
	await noTabs();
	await inbox.click();
	await expect(tab(page, LONG_NAME)).toHaveAttribute("aria-selected", "true");
	expect((await move("inbox")).ok()).toBe(true);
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

// In each language, with counts that need the room kept for them: Dutch and Arabic write a longer line than English.
for (const [language, count, name] of [
	["en", "234 unread", "Sales"],
	["nl", "234 ongelezen", "Sales"],
	["ar", "234 غير مقروءة", "Sales"],
] as const)
	test(`with one mailbox chosen the first list waits for no counts, and nothing moves when they arrive (${language})`, async ({
		browser,
	}) => {
		// At this width four tabs are as narrow as they get.
		const { page, errors } = await openPage(browser, {
			width: 1024,
			storage: { "kite-interface-language": language, "kite-layout-sync": "off" },
		});
		// The app icon's badge asks for every mailbox's counts as soon as the page starts, and the tabs then share its
		// answer. Without a badge the tabs are the only ones to ask.
		await page.addInitScript(() => Reflect.deleteProperty(Navigator.prototype, "setAppBadge"));
		const sales = page.locator(`#kite-mailbox-tab-${byName(name).id}`);
		const rows = page.locator("[data-message-row]");
		await page.goto("/inbox");
		await sales.click();
		await expect(rows.filter({ hasText: subject("quote") })).toBeVisible();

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
				const response = await route.fetch();
				const body = (await response.json()) as { counts: { mailboxes: { folders?: Record<string, unknown> }[] } };
				for (const mailbox of body.counts.mailboxes) mailbox.folders = { inbox: { total: 400, unread: 234 } };
				await route.fulfill({ response, json: body });
			},
		);
		await page.reload();
		await expect(rows.filter({ hasText: subject("quote") })).toBeVisible({ timeout: 60_000 });
		await expect.poll(() => order).toContain("tab counts asked");
		expect(order[0]).toBe("list answered");

		await page.evaluate(() => document.fonts.ready.then(() => undefined));
		await expect(sales).toHaveAttribute("aria-selected", "true");
		await expect(sales.locator(".glass-tab-count")).toHaveText("");
		const places = () =>
			page
				.locator('[data-mailbox-tabs] [role="tab"], [data-message-row]')
				.evaluateAll((elements) =>
					elements.map((element) => element.getBoundingClientRect()).map((box) => [box.left, box.top, box.width]),
				);
		const before = await places();
		release();
		await expect(sales.locator(".glass-tab-count")).toHaveText(count);
		expect(await places()).toEqual(before);
		// The whole line fits in the room that was kept for it.
		const cut = await page
			.locator("[data-mailbox-tabs] .glass-tab-count")
			.evaluateAll((lines) =>
				lines.filter((line) => line.scrollWidth > line.clientWidth).map((line) => line.textContent),
			);
		expect(cut).toEqual([]);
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

test("no place in the narrow strip has its name broken inside a word, in any language", async ({ browser }) => {
	for (const language of ["en", "nl", "ar"]) {
		const { page } = await openPage(browser, {
			storage: { "kite-interface-language": language, "kite-layout-sync": "off" },
		});
		await page.goto("/inbox");
		await expect(page.locator("[data-message-row]").first()).toBeVisible({ timeout: 60_000 });
		const names = strip(page).locator(".rail-strip-label");
		await expect(names.first()).toBeVisible();
		await page.evaluate(() => document.fonts.ready.then(() => undefined));
		// A name may take a second line, but only between two words.
		const broken = await names.evaluateAll((labels) =>
			labels
				.filter((label) => {
					const range = document.createRange();
					range.selectNodeContents(label);
					const lines = new Set([...range.getClientRects()].map((box) => Math.round(box.top)));
					return lines.size > label.textContent!.trim().split(/\s+/).length;
				})
				.map((label) => label.textContent),
		);
		expect(broken, language).toEqual([]);
		expect(await names.count()).toBeGreaterThanOrEqual(8);
		// Nor does one reach the edge of the strip.
		const [edge, boxes] = [await boxOf(strip(page)), await Promise.all((await names.all()).map(boxOf))];
		expect(Math.min(...boxes.map((box) => box.x - edge.x)), language).toBeGreaterThanOrEqual(4);
		expect(Math.min(...boxes.map((box) => edge.x + edge.width - box.x - box.width)), language).toBeGreaterThanOrEqual(
			4,
		);
		await page.context().close();
	}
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
	await waitForStartupScreen(page);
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

/** Texts of the open message's one-line head that lie over each other or run off the page. */
const headProblems = (page: Page) =>
	page
		.locator("article[data-message-id]")
		.last()
		.evaluate((article) => {
			const line = article.querySelector<HTMLElement>(".glass-msg-line")!;
			// The words themselves: a box too small for them would hide what runs over its edge.
			const words = (element: Element) => {
				const range = document.createRange();
				range.selectNodeContents(element);
				return range.getBoundingClientRect();
			};
			const parts = {
				name: line.firstElementChild!.getBoundingClientRect(),
				recipients: line.querySelector(".glass-msg-to")!.getBoundingClientRect(),
				time: words(line.querySelector(".glass-msg-time")!),
				actions: line.querySelector(".glass-msg-aside")!.getBoundingClientRect(),
			};
			const bounds = line.getBoundingClientRect();
			const named = Object.entries(parts);
			return named.flatMap(([name, box], index) => [
				...(box.width < 24 || box.left < bounds.left - 8 || box.right > bounds.right + 9
					? [`${name} does not fit`]
					: []),
				...named
					.slice(index + 1)
					.filter(
						([, other]) =>
							box.left < other.right - 0.5 &&
							other.left < box.right - 0.5 &&
							box.top < other.bottom - 0.5 &&
							other.top < box.bottom - 0.5,
					)
					.map(([other]) => `${name} over ${other}`),
			]);
		});

test("a long sender or recipient never pushes the time over the star or off the screen", async ({ browser }) => {
	test.setTimeout(240_000);
	const home = mailboxes.find((mailbox) => mailbox.id === user.mailboxId)!;
	const people = ["Annemarie van den Example-Harrington", "Bartholomew Longfellow of Example", "Christina Example"];
	const cc = people.map((person, index) => `"${person}" <person${index}@example-company.test>`).join(", ");
	const cases: [string, Mailbox, { from?: string; header?: string; cc?: string }][] = [
		["own", byName(LONG_NAME), {}],
		["address", home, { header: "annemarie.example@example-company.test" }],
		["people", home, { header: `"${people[0]}" <annemarie@example-company.test>`, cc }],
		["sender", home, { from: `"The harbour office for planning and permits of Example" <office@outside.test>` }],
	];
	for (const [name, to, { from, header, cc: copies }] of cases) {
		const mail = {
			from: from ?? `"Outside Sender" <sender@outside.test>`,
			to: addressOf(to),
			subject: subject(name),
			text: "Who it is to is long.",
			...(copies ? { headers: { Cc: copies } } : {}),
		};
		ids.set(name, (await deliverInbound(user.api, mail, buildMime({ ...mail, to: header ?? mail.to }))).id);
	}
	for (const width of [390, 320]) {
		const { page } = await openPage(browser, { width, height: 844, phone: true });
		for (const [name] of cases) {
			await page.goto(`/inbox/${ids.get(name)}`);
			await expect(page.getByRole("heading", { level: 1, name: subject(name) })).toBeVisible({ timeout: 60_000 });
			await expect(page.locator(".glass-msg-aside").getByRole("button").first()).toBeVisible();
			expect.soft(await headProblems(page), `${name} at ${width} px`).toEqual([]);
		}
		await page.context().close();
	}
	// On a desktop the reader is as narrow beside the lanes of Side by side.
	const { page } = await openPage(browser, { storage: { "kite-inbox-view": "lanes", "kite-layout-sync": "off" } });
	for (const [name] of cases) {
		await page.goto(`/inbox/${ids.get(name)}`);
		await expect(page.locator(".glass-lanes-layout")).toBeVisible({ timeout: 60_000 });
		await expect(page.getByRole("heading", { level: 1, name: subject(name) })).toBeVisible({ timeout: 60_000 });
		await expect(page.locator(".glass-msg-aside").getByRole("button").first()).toBeVisible();
		expect.soft(await headProblems(page), `${name} beside the lanes`).toEqual([]);
	}
	await page.context().close();
});

for (const [name, event] of [
	["the mailbox list is read again", "kite:mailboxes-changed"],
	["its mail is asked for again", "kite:messages-changed"],
] as const)
	test(`a mailbox that is gone gives way to one the user still has once ${name}`, async ({ browser }) => {
		const lost = await addMailbox(`lost${uniqueToken("")}`, "Visitors");
		const { page, errors } = await openPage(browser);
		await openInbox(page);
		await tab(page, "Visitors").click();
		await expect(tab(page, "Visitors")).toHaveAttribute("aria-selected", "true");
		await expect(page.getByRole("heading", { name: "Inbox is clear" })).toBeVisible();
		const removed = await admin.delete(`/api/mailboxes/${lost}`);
		expect(removed.ok(), await removed.text()).toBe(true);

		// Until the new mailbox list is there, an empty list must not say that a mailbox without access is clear.
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		await page.route("**/api/mailboxes", async (route) => {
			await held;
			await route.continue();
		});
		await page.evaluate((type) => window.dispatchEvent(new Event(type)), event);
		if (event === "kite:messages-changed") {
			await expect(page.getByRole("heading", { name: "This mailbox is not available" })).toBeVisible();
			await expect(page.getByRole("heading", { name: "Inbox is clear" })).toHaveCount(0);
		}
		release();

		// The account's first mailbox takes its place, as it does on a new visit: chosen, and the one Tab stop.
		await expect(tab(page, "Visitors")).toHaveCount(0);
		const chosen = tabs(page).locator('[role="tab"][aria-selected="true"]');
		await expect(chosen).toHaveId(`kite-mailbox-tab-${user.mailboxId}`);
		await expect(tabs(page).locator('[role="tab"][tabindex="0"]')).toHaveCount(1);
		await expect(chosen).toHaveAttribute("tabindex", "0");
		await expect(row(page, "home")).toBeVisible();
		// Only the refused request itself is in the console.
		expect(errors.filter((error) => !error.includes("404"))).toEqual([]);
		await page.context().close();
	});

// Eight pixels under the header, as in the picture the design was chosen from.
test("with several pages and a starred email the first email starts as high as in a short list", async ({
	browser,
}) => {
	test.setTimeout(240_000);
	const top = async (page: Page) => (await boxOf(list(page).locator("[data-message-row]").first())).y;
	const sizes = [{ width: 1440 }, { width: 390, height: 844, phone: true }];
	const short: number[] = [];
	for (const size of sizes) {
		const { page } = await openPage(browser, size);
		await openInbox(page);
		short.push(await top(page));
		await page.context().close();
	}
	// The picture's own number, where the first email's row began.
	expect(short[0]).toBeLessThanOrEqual(126);

	const home = mailboxes.find((mailbox) => mailbox.id === user.mailboxId)!;
	for (let index = 0; index < 26; index++)
		await postInbound(user.api, {
			from: `"Outside Sender" <sender@outside.test>`,
			to: addressOf(home),
			subject: subject(`page ${index}`),
			text: "One of many.",
		});
	const inbox = async (limit: number) => {
		const answer = await user.api.get(`/api/messages?status=received&group=thread&limit=${limit}`);
		return (await answer.json()) as { total: number; messages: { id: string; subject: string | null }[] };
	};
	await expect.poll(async () => (await inbox(25)).total, { timeout: 120_000 }).toBeGreaterThan(25);
	const { messages } = await inbox(25);
	const starred = messages[10]!.id;
	expect((await user.api.post(`/api/messages/${starred}/star`)).ok()).toBe(true);

	for (const [index, size] of sizes.entries()) {
		const { page, errors } = await openPage(browser, size);
		await page.goto("/inbox");
		const rows = list(page).locator("[data-message-row]");
		await expect(rows).toHaveCount(25, { timeout: 60_000 });
		// The startup screen lies over the page until its last step, and this test asks what the pointer reaches.
		await waitForStartupScreen(page);
		// The starred email is still first, with its star, and the others follow under their own name.
		await expect(rows.first()).toHaveAttribute("data-message-row", starred);
		await expect(rows.first().locator(".glass-row-starred")).toBeVisible();
		const others = await boxOf(list(page).getByText("Primary", { exact: true }));
		expect(others.y).toBeGreaterThanOrEqual((await boxOf(rows.first())).y + (await boxOf(rows.first())).height);
		expect(await top(page)).toBe(short[index]);

		// The page count and its arrows are on screen under the rows, wherever the list is scrolled to, and cover none.
		const next = page.getByRole("button", { name: "Next page" });
		const range = page.getByText(/^1 - 25 of \d+$/);
		await expect(range).toBeInViewport({ ratio: 1 });
		await expect(next).toBeInViewport({ ratio: 1 });
		const scroller = page.locator("[data-density]").filter({ has: rows.first() });
		const bottom = (await boxOf(scroller)).y + (await boxOf(scroller)).height;
		expect((await boxOf(next)).y).toBeGreaterThanOrEqual(bottom - 1);
		const [nextBox, reached] = [
			await boxOf(next),
			await next.evaluate((button) => {
				const box = button.getBoundingClientRect();
				return button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
			}),
		];
		expect(reached).toBe(true);
		if (size.phone) expect(Math.min(nextBox.width, nextBox.height)).toBeGreaterThanOrEqual(44);

		// A new page starts at its top, and the arrows stay where they are, so they can be pressed again.
		await scroller.evaluate((element) => (element.scrollTop = element.scrollHeight));
		await next.focus();
		await page.keyboard.press("Enter");
		await expect(rows.first()).not.toHaveAttribute("data-message-row", starred);
		await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(0);
		await expect(next).toBeFocused();
		await expect(page.getByRole("button", { name: "Previous page" })).toBeEnabled();

		// So does another mailbox's list, also one seen before, which is there at once.
		await page.getByRole("button", { name: "Previous page" }).click();
		await expect(rows).toHaveCount(25);
		const homeTab = page.locator(`#kite-mailbox-tab-${home.id}`);
		for (const chosen of [homeTab, allTab(page), homeTab]) {
			await scroller.evaluate((element) => (element.scrollTop = element.scrollHeight));
			expect(await scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
			await chosen.click();
			await expect(chosen).toHaveAttribute("aria-selected", "true");
			await expect(rows).toHaveCount(25);
			await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(0);
		}
		expect(errors).toEqual([]);
		await page.context().close();
	}

	// The next test starts from a short list again.
	const many = (await inbox(100)).messages.filter((message) => message.subject?.startsWith(subject("page ")));
	const trashed = await user.api.post("/api/messages/bulk", {
		data: { messageIds: many.map((message) => message.id), action: "trash" },
	});
	expect(trashed.ok(), await trashed.text()).toBe(true);
	expect(many).toHaveLength(26);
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

test("the counts a view starts from already leave out the email just opened", async ({ browser }) => {
	const sales = byName("Sales");
	for (const name of ["fresh one", "fresh two"])
		await deliverInbound(user.api, {
			from: `"Outside Sender" <sender@outside.test>`,
			to: addressOf(sales),
			subject: subject(name),
			text: "Invented mail, unread until it is opened.",
		});
	const counted = await user.api.get(`/api/messages/counts?mailboxId=${sales.id}`);
	const { counts } = (await counted.json()) as { counts: { folders: { inbox: { unread: number } } } };
	const before = counts.folders.inbox.unread;
	const { page, errors } = await openPage(browser);
	// No live updates: what the next view shows comes from this tab alone.
	await page.routeWebSocket("**/api/realtime", () => {});
	await openInbox(page, "fresh one");
	await tab(page, "Sales").click();
	const unread = (count: number) => new RegExp(`, ${count} unread$`);
	await expect(tab(page, "Sales")).toHaveAccessibleName(unread(before));
	const asked: string[] = [];
	page.on("request", (request) => {
		if (new URL(request.url()).pathname === "/api/messages/counts") asked.push(request.url());
	});
	// Every number the menu's Inbox and the Sales tab ever show from here on.
	await page.evaluate(() => {
		const shown = new Set<string>();
		const note = () => {
			const link = document.querySelector('[data-glass-sheet="far"] a[href="/inbox"]');
			const count = link?.textContent?.match(/\d+/)?.[0];
			if (count) shown.add(count);
		};
		new MutationObserver(note).observe(document.body, { subtree: true, childList: true, characterData: true });
		Object.assign(window, { e2eShown: shown });
	});
	const read = page.waitForResponse((response) => response.url().endsWith("/api/messages/bulk"));
	await row(page, "fresh one").click();
	expect((await read).ok()).toBe(true);
	await expect(tab(page, "Sales")).toHaveAccessibleName(unread(before - 1));
	await page.evaluate(() => (window as unknown as { e2eShown: Set<string> }).e2eShown.clear());

	await strip(page).getByRole("link", { name: "Calendar" }).click();
	await expect(page).toHaveURL(/\/calendar$/);
	const inbox = strip(page).getByRole("link", { name: /^Inbox/ });
	await expect(inbox).toContainText(String(before - 1));
	await inbox.click();
	await expect(tab(page, "Sales")).toHaveAccessibleName(unread(before - 1));
	const shown = await page.evaluate(() => [...(window as unknown as { e2eShown: Set<string> }).e2eShown]);
	expect(shown).not.toContain(String(before));
	expect(asked).toEqual([]);
	expect(errors).toEqual([]);
	await page.context().close();
});
