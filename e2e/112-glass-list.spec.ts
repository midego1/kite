import { expect, test, type APIRequestContext, type Browser, type Locator, type Page } from "@playwright/test";
import { createSignedInAccount } from "./support/auto-read";
import { STORAGE_STATE } from "./support/constants";
import {
	apiContext,
	deliverInbound,
	postInbound,
	suppressMailboxTour,
	uniqueToken,
	waitForStartupScreen,
} from "./support/helpers";
import { chooseListAction, listActionsButton, selectAllVisible } from "./support/list-header";
import { openNavMore, turnShortcutsOff } from "./support/nav";

// The glass design's list view: the opt-in switch, two-line and one-line rows with their read marks and mailbox tags,
// one Tab stop for the list, the list keys, bulk actions, the pager, empty states and the phone list.

test.describe.configure({ mode: "serial" });

let user: Awaited<ReturnType<typeof createSignedInAccount>>;
let storageState: Awaited<ReturnType<APIRequestContext["storageState"]>>;
let address: string;
let token: string;

const subject = (name: string) => `${token} ${name}`;

async function deliver(name: string) {
	await deliverInbound(user.api, {
		from: `"List Sender" <list@outside.test>`,
		to: address,
		subject: subject(name),
		text: `Body of ${name}.`,
	});
}

test.beforeAll(async () => {
	test.setTimeout(240_000);
	token = uniqueToken("list");
	const admin = await apiContext(STORAGE_STATE);
	const username = `gl${token.slice(-8)}`;
	user = await createSignedInAccount(admin, username);
	await admin.dispose();
	const { mailboxes } = (await (await user.api.get("/api/mailboxes")).json()) as {
		mailboxes: { id: string; localPart: string; hostname: string }[];
	};
	const mailbox = mailboxes.find((item) => item.id === user.mailboxId)!;
	address = `${mailbox.localPart}@${mailbox.hostname}`;
	// Delivered oldest first, so the list shows them newest first.
	for (const name of ["alpha", "bravo", "charlie", "delta"]) await deliver(name);
	storageState = await user.api.storageState();
});

test.afterAll(async () => {
	await user?.api.dispose();
});

async function openPage(
	browser: Browser,
	{ width = 1400, height = 900, phone = false, glass = true } = {},
): Promise<{ page: Page; errors: string[] }> {
	const context = await browser.newContext({
		storageState,
		viewport: { width, height },
		...(phone ? { isMobile: true, hasTouch: true } : {}),
	});
	// The account's choice wins over the browser's, so both are set.
	const design = glass ? "glass" : "classic";
	const saved = await user.api.patch("/api/settings/layout", { data: { layout: { inboxDesign: design } } });
	expect(saved.ok(), await saved.text()).toBe(true);
	if (glass) await context.addInitScript(() => localStorage.setItem("kite-inbox-design", "glass"));
	const page = await context.newPage();
	await suppressMailboxTour(page);
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => {
		if (message.type() === "error") errors.push(message.text());
	});
	return { page, errors };
}

const list = (page: Page, name = "Inbox") => page.getByRole("list", { name, exact: true });
const row = (page: Page, name: string) =>
	list(page)
		.locator("[data-message-row]")
		.filter({ has: page.getByText(subject(name), { exact: true }) });
const rowLink = (page: Page, name: string) => row(page, name).getByRole("link");
const star = (page: Page, name: string) => row(page, name).getByRole("button", { name: "Star", exact: true });
const countsLine = (page: Page) => page.locator("[data-counts-line]");

async function openInbox(page: Page, newest = "delta") {
	await page.goto("/inbox");
	await expect(rowLink(page, newest)).toBeVisible({ timeout: 60_000 });
	// A row under the startup screen already counts as visible, and keys do nothing there.
	await waitForStartupScreen(page);
}

test("the design is off until switched on in Settings, and follows the account", async ({ browser }) => {
	test.setTimeout(120_000);
	const { page, errors } = await openPage(browser, { glass: false });
	await openInbox(page);
	await expect(page.locator("html")).not.toHaveAttribute("data-inbox", /.*/);
	await expect(page.locator(".glass-row")).toHaveCount(0);
	await expect(countsLine(page)).toHaveCount(0);

	await page.goto("/settings/appearance");
	const setting = page.getByRole("switch", { name: "New inbox design (preview)" });
	await expect(setting).not.toBeChecked();
	await setting.click();
	await expect(setting).toBeChecked();
	await openInbox(page);
	await expect(page.locator("html")).toHaveAttribute("data-inbox", "glass");
	await expect(row(page, "delta")).toHaveClass(/glass-row/);
	await expect
		.poll(async () => ((await (await user.api.get("/api/settings/layout")).json()) as { layout?: object }).layout)
		.toMatchObject({ inboxDesign: "glass" });

	await page.goto("/settings/appearance");
	await expect(setting).toBeChecked();
	await setting.click();
	await expect(setting).not.toBeChecked();
	await openInbox(page);
	await expect(page.locator("html")).not.toHaveAttribute("data-inbox", /.*/);
	await expect(page.locator(".glass-row")).toHaveCount(0);
	await expect
		.poll(async () => ((await (await user.api.get("/api/settings/layout")).json()) as { layout?: object }).layout)
		.toMatchObject({ inboxDesign: "classic" });
	expect(errors).toEqual([]);
	await page.context().close();
});

test("rows say what is read, name their mailbox, and the header counts them", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await openInbox(page);
	await expect(countsLine(page)).toHaveText(/^4 conversations, 4 unread\. Checked .+\.$/);
	for (const name of ["alpha", "bravo", "charlie", "delta"]) {
		await expect(row(page, name).getByTestId("message-mailbox-label")).toContainText("Mailbox:");
		await expect(row(page, name).locator("[data-read-mark]")).toHaveAttribute("data-read-mark", "8");
	}
	await expect(rowLink(page, "delta")).toHaveAccessibleName(new RegExp(`^Unread\\. List Sender`));

	const views = page.getByRole("group", { name: "View" });
	await expect(views.getByRole("button", { name: "List" })).toHaveAttribute("aria-pressed", "true");
	await expect(views.getByRole("button", { name: "Side by side" })).toHaveAttribute("aria-pressed", "false");
	// Every chip shows its whole word.
	for (const chip of await page.getByRole("group", { name: "Show" }).getByRole("button").all()) {
		await expect(chip).toHaveAccessibleName(/^(Unread|Starred)$/);
		expect(await chip.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
	}
	await chooseListAction(page, "Refresh");
	await expect(countsLine(page)).toHaveText(/^4 conversations/);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("a narrow list marks the mailbox with its swatch, and a wide one with its name", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await openInbox(page);
	const first = row(page, "delta");
	const tag = first.getByTestId("message-mailbox-label");
	const name = tag.locator(".glass-row-box-name");
	const width = async (locator: Locator) => (await locator.boundingBox())!.width;
	// The default list width: the name is only for assistive technology and the title.
	expect(await width(name)).toBeLessThanOrEqual(1);
	await expect(tag).toContainText("Mailbox:");
	await expect(tag).toHaveAttribute("title", /\S+@\S+/);
	await expect(tag.locator("[data-label-dot]")).toBeVisible();
	// The subject's line runs under the time.
	const text = (await first.locator(".glass-row-text").boundingBox())!;
	const when = (await first.locator("time").boundingBox())!;
	expect(text.x + text.width).toBeGreaterThan(when.x + when.width / 2);

	const handle = page.getByRole("separator", { name: "Resize message list" });
	await handle.focus();
	await expect(async () => {
		await page.keyboard.press("ArrowRight");
		expect(await width(name)).toBeGreaterThan(10);
	}).toPass();
	expect(errors).toEqual([]);
	await page.context().close();
});

test("search keeps to its field: results are named, Enter goes to them, Escape clears", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await openInbox(page);
	const field = page.getByTestId("mail-search-panel").getByRole("textbox", { name: "Search mail" });
	const title = page.locator(".glass-head-title");
	await field.fill(subject("bravo"));
	await expect(title).toHaveText(`Results for “${subject("bravo")}”`);
	await expect(countsLine(page)).toHaveText("1 conversation in Inbox");
	await field.press("Enter");
	await expect(rowLink(page, "bravo")).toBeFocused();

	await field.focus();
	// The first Escape may close the suggestions; the next one empties the field.
	await expect(async () => {
		await page.keyboard.press("Escape");
		await expect(field).toHaveValue("", { timeout: 1_000 });
	}).toPass();
	await expect(title).toHaveText("Inbox");

	await field.fill(`${token} nothing-like-this`);
	await expect(page.getByRole("heading", { name: `No mail matches “${token} nothing-like-this”` })).toBeVisible();
	await page.locator(".glass-empty").getByRole("button", { name: "Clear search" }).click();
	await expect(rowLink(page, "delta")).toBeVisible();
	await expect(field).toHaveValue("");
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the list is one Tab stop; the arrow keys move between rows and a row's controls", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await openInbox(page);
	const tabbable = list(page).locator(
		'[data-message-row] :is(a[href], button, input, [tabindex]):not([tabindex="-1"])',
	);
	await expect(tabbable).toHaveCount(1);

	// The skip link goes to the list on screen, and Tab from there to its current row.
	const skip = page.getByRole("link", { name: "Skip to main content" });
	await skip.focus();
	await page.keyboard.press("Enter");
	await expect(list(page)).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(rowLink(page, "delta")).toBeFocused();

	await page.keyboard.press("ArrowDown");
	await expect(rowLink(page, "charlie")).toBeFocused();
	await expect(tabbable).toHaveCount(1);
	await page.keyboard.press("ArrowRight");
	await page.keyboard.press("ArrowRight");
	await page.keyboard.press("ArrowRight");
	await page.keyboard.press("ArrowRight");
	await page.keyboard.press("ArrowRight");
	await expect(star(page, "charlie")).toBeFocused();
	await rowLink(page, "charlie").focus();
	await page.keyboard.press("ArrowLeft");
	await expect(row(page, "charlie").getByRole("checkbox")).toBeFocused();
	await page.keyboard.press("ArrowRight");
	await expect(rowLink(page, "charlie")).toBeFocused();

	// Tab leaves the list instead of walking its rows.
	await page.keyboard.press("Tab");
	await expect.poll(() => list(page).evaluate((element) => element.contains(document.activeElement))).toBe(false);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("j, k, x, s, Shift+I, Shift+U, e and # work on the rows, and g s only goes to Starred", async ({ browser }) => {
	test.setTimeout(120_000);
	const { page, errors } = await openPage(browser);
	await openInbox(page);

	await page.keyboard.press("j");
	await expect(rowLink(page, "delta")).toBeFocused();
	// Shift+S is not the star key: were it, the s after it would take the star off again.
	await page.keyboard.press("Shift+S");
	await page.keyboard.press("s");
	await expect(star(page, "delta")).toHaveAttribute("aria-pressed", "true");
	await page.keyboard.press("s");
	await expect(star(page, "delta")).toHaveAttribute("aria-pressed", "false");

	await page.keyboard.press("Shift+I");
	await expect(row(page, "delta").locator("[data-read-mark]")).toHaveAttribute("data-read-mark", "0");
	await expect(countsLine(page)).toHaveText(/^4 conversations, 3 unread\./);
	await rowLink(page, "delta").focus();
	await page.keyboard.press("Shift+U");
	await expect(row(page, "delta").locator("[data-read-mark]")).toHaveAttribute("data-read-mark", "8");

	await rowLink(page, "delta").focus();
	await page.keyboard.press("x");
	await expect(page.getByText("1 selected")).toBeVisible();
	await page.keyboard.press("x");
	await expect(page.getByText("1 selected")).toHaveCount(0);

	await page.keyboard.press("j");
	await expect(rowLink(page, "charlie")).toBeFocused();
	await page.keyboard.press("e");
	await expect(row(page, "charlie")).toHaveCount(0);
	await rowLink(page, "bravo").focus();
	await page.keyboard.press("#");
	await expect(row(page, "bravo")).toHaveCount(0);

	await rowLink(page, "delta").focus();
	await page.keyboard.press("g");
	await page.keyboard.press("s");
	await expect(page).toHaveURL(/\/starred/);
	await expect(page.getByRole("heading", { name: "No starred mail" })).toBeVisible();

	await openInbox(page);
	await expect(star(page, "delta")).toHaveAttribute("aria-pressed", "false");
	await rowLink(page, "delta").focus();
	await page.keyboard.press("Enter");
	await expect(page.getByRole("heading", { level: 1, name: subject("delta") })).toBeVisible();
	await expect(rowLink(page, "delta")).toHaveAttribute("aria-current", "true");

	// With a message open, Shift+U is never the reader's "u" (Back to List), with or without checked rows.
	await page.evaluate(() => {
		const back = history.back.bind(history);
		history.back = () => {
			document.documentElement.dataset.wentBack = "yes";
			back();
		};
	});
	const root = page.locator("html");
	const reading = page.url();
	await page.keyboard.press("Shift+U");
	await expect(root).not.toHaveAttribute("data-went-back");
	expect(page.url()).toBe(reading);
	await row(page, "delta").getByRole("checkbox").click();
	await expect(page.getByText("1 selected")).toBeVisible();
	const marked = page.waitForResponse((response) => response.url().endsWith("/api/messages/bulk"));
	await page.keyboard.press("Shift+U");
	expect((await marked).ok()).toBe(true);
	// The bulk action closes the open message itself, as the toolbar's buttons do; the reader's "u" stays out of it.
	await expect(page).toHaveURL(/\/inbox$/);
	await expect(root).not.toHaveAttribute("data-went-back");
	// Without a reload: the row was opened, so it drops its own "read" when the list marks it unread.
	await expect(row(page, "delta").locator("[data-read-mark]")).toHaveAttribute("data-read-mark", "8");
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the star, the bulk actions and the pager work by pointer", async ({ browser }) => {
	test.setTimeout(240_000);
	// Enough for a second page of 25.
	const extra = Array.from({ length: 25 }, (_, index) => subject(`page ${index}`));
	for (const name of extra)
		await postInbound(user.api, { from: "list@outside.test", to: address, subject: name, text: "More." });
	await expect
		.poll(
			async () => {
				const response = await user.api.get(`/api/messages?status=received&mailboxId=${user.mailboxId}&limit=1`);
				return ((await response.json()) as { total: number }).total;
			},
			{ timeout: 120_000 },
		)
		.toBe(27);

	const { page, errors } = await openPage(browser);
	await page.goto("/inbox");
	const rows = list(page).locator("[data-message-row]");
	await expect(rows).toHaveCount(25);
	const first = rows.first();
	await first.getByRole("button", { name: "Star", exact: true }).click();
	await expect(first.getByRole("button", { name: "Star", exact: true })).toHaveAttribute("aria-pressed", "true");
	await first.hover();
	await first.getByRole("button", { name: "Mark as read", exact: true }).click();
	await expect(first.locator("[data-read-mark]")).toHaveAttribute("data-read-mark", "0");

	await page.getByRole("button", { name: "Next page" }).click();
	await expect(rows).toHaveCount(2);
	await page.getByRole("button", { name: "Previous page" }).click();
	await expect(rows).toHaveCount(25);

	await selectAllVisible(page);
	await expect(page.getByText("25 selected")).toBeVisible();
	await expect(rows.first()).toHaveAttribute("data-selected", "");
	// The read mark is in the selection row itself, as an icon in a narrow list.
	const toolbar = page.getByTestId("bulk-toolbar");
	await toolbar.getByRole("button", { name: "Mark as read", exact: true }).click();
	await expect(list(page).locator('[data-read-mark="8"]')).toHaveCount(0);
	await expect(countsLine(page)).toHaveText(/Checked .+\.$/);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("an empty folder says so in a heading, and the phone list fits with 44px controls", async ({ browser }) => {
	test.setTimeout(120_000);
	const wide = await openPage(browser);
	await wide.page.goto("/spam");
	await expect(wide.page.getByRole("heading", { name: "No spam" })).toBeVisible();
	await wide.page.context().close();

	const { page, errors } = await openPage(browser, { width: 390, height: 844, phone: true });
	await page.goto("/inbox");
	const rows = list(page).locator("[data-message-row]");
	await expect(rows).toHaveCount(25);
	const first = rows.first();
	await expect(first.getByTestId("message-mailbox-label")).toBeVisible();
	await expect(first.getByRole("button", { name: /^More actions for/ })).toBeVisible();
	const starBox = await first.getByRole("button", { name: "Star", exact: true }).boundingBox();
	expect(starBox!.width).toBeGreaterThanOrEqual(44);
	expect(starBox!.height).toBeGreaterThanOrEqual(44);
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
	await expect(listActionsButton(page)).toBeVisible();
	// A finger has no title to point at: the narrow tag's mailbox is in words in the ⋯ sheet and on a checked row.
	const name = first.getByTestId("message-mailbox-label").locator(".glass-row-box-name");
	const nameWidth = async (locator: Locator) => (await locator.boundingBox())!.width;
	expect(await nameWidth(name)).toBeLessThanOrEqual(1);
	// The ⋯ sheet lists every row action, the star among them.
	await first.getByRole("button", { name: /^More actions for/ }).click();
	await expect(page.getByRole("dialog").getByRole("button", { name: /^(Star|Unstar)$/ })).toBeVisible();
	// The row's tag alone carries the test id; the sheet's copy of it must not answer to it too.
	await expect(page.getByRole("dialog").getByTestId("message-mailbox-label")).toHaveCount(0);
	const inSheet = page.getByRole("dialog").locator(".row-sheet-mailbox [data-label-variant='tag']");
	await expect(inSheet).toContainText(address.split("@")[0]);
	expect(await nameWidth(inSheet.locator(".glass-row-box-name"))).toBeGreaterThan(10);
	await page.keyboard.press("Escape");
	await expect(page.getByRole("dialog")).toHaveCount(0);
	// Every folder's rows can be checked, by long press or "Select messages", with or without a ⋯ sheet.
	await chooseListAction(page, "Select messages");
	await first.getByRole("checkbox").click();
	await expect.poll(() => nameWidth(name)).toBeGreaterThan(10);
	expect(
		await nameWidth(rows.nth(1).getByTestId("message-mailbox-label").locator(".glass-row-box-name")),
	).toBeLessThanOrEqual(1);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("an action waiting for the drawer is dropped when the window leaves the drawer's width", async ({ browser }) => {
	const { page, errors } = await openPage(browser, { width: 900 });
	// With shortcuts off the drawer lists the assistant, whose action waits for the drawer to close.
	await turnShortcutsOff(page);
	await openNavMore(page);
	await page.goto("/inbox");
	const menu = page.getByRole("button", { name: "Open menu", exact: true }).filter({ visible: true });
	const drawer = page.getByRole("dialog", { name: "Menu" });
	const assistant = page.getByRole("region", { name: "Email assistant" });
	await menu.click();
	await expect(drawer).toBeVisible();
	// The drawer never finishes leaving by itself, so only the window growing under it can end the close.
	const held = await page.addStyleTag({
		content: '[role="dialog"][data-state="closed"] { animation-duration: 600s !important; }',
	});
	await drawer.getByRole("button", { name: "Open email assistant" }).click();
	await page.setViewportSize({ width: 1400, height: 900 });
	await expect(page.getByRole("button", { name: "Open menu", exact: true }).filter({ visible: true })).toHaveCount(0);
	// The unmounting drawer still hands focus back a task later; nothing may open with it.
	await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));
	await expect(assistant).toHaveCount(0);
	await held.evaluate((element) => (element as Element).remove());

	// Back in a narrow window, closing the drawer must not open what was asked for earlier.
	await page.setViewportSize({ width: 900, height: 900 });
	await menu.click();
	await expect(drawer).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(drawer).toHaveCount(0, { timeout: 15_000 });
	await expect(menu).toBeFocused();
	await expect(assistant).toHaveCount(0);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("a conversation of two messages counts once in the header", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await page.goto("/inbox");
	const line = countsLine(page);
	await expect(line).toHaveText(/^\d+ conversations?[,.]/, { timeout: 60_000 });
	const before = Number.parseInt((await line.textContent())!, 10);

	const root = `<${token}-root@outside.test>`;
	const from = `"List Sender" <list@outside.test>`;
	const thread = subject("echo");
	await deliverInbound(user.api, { from, to: address, subject: thread, text: "First.", messageId: root });
	await deliverInbound(user.api, { from, to: address, subject: `Re: ${thread}`, text: "Second.", inReplyTo: root });
	await page.reload();
	await expect(line).toHaveText(new RegExp(`^${before + 1} conversations`), { timeout: 60_000 });
	// Both messages are the one newest row.
	await expect(list(page).locator("[data-message-row]").filter({ hasText: thread })).toHaveCount(1);
	expect(errors).toEqual([]);
	await page.context().close();
});

// Last: the width set here follows the account into later pages.
test("on a wide window the list takes the design's width until someone sets one, the classic default too", async ({
	browser,
}) => {
	const { page, errors } = await openPage(browser, { width: 1700 });
	const panel = page.locator("#kite-message-list-panel");
	const width = async () => Math.round((await panel.boundingBox())!.width);
	await page.goto("/inbox");
	// Whatever mail the tests above left in the Inbox.
	const rows = list(page).locator("[data-message-row]");
	await expect(rows.first()).toBeVisible({ timeout: 60_000 });
	await waitForStartupScreen(page);
	await expect.poll(width).toBeGreaterThan(500);

	const handle = (await page.getByRole("separator", { name: "Resize message list" }).boundingBox())!;
	const [x, y] = [handle.x + handle.width / 2, handle.y + handle.height / 2];
	await page.mouse.move(x, y);
	await page.mouse.down();
	await page.mouse.move(x - ((await width()) - 360), y, { steps: 8 });
	await page.mouse.up();
	await expect.poll(width).toBe(360);
	await expect
		.poll(async () => ((await (await user.api.get("/api/settings/layout")).json()) as { layout?: object }).layout)
		.toMatchObject({ listWidth: 360 });
	await page.reload();
	await expect(rows.first()).toBeVisible();
	await expect.poll(width).toBe(360);
	expect(errors).toEqual([]);
	await page.context().close();
});
