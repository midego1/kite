import { expect, test, type APIRequestContext, type Browser, type Locator, type Page } from "@playwright/test";
import { createSignedInAccount } from "./support/auto-read";
import { STORAGE_STATE } from "./support/constants";
import { apiContext, deliverInbound, setSendingSettings, suppressMailboxTour, uniqueToken } from "./support/helpers";

// The glass design's composer, send bars, toasts and help dialog: what a second send, a second "New message" or a
// send still on its way may not take away, the address error, snooze undo and the short and narrow screens.

test.describe.configure({ mode: "serial" });

const RECIPIENT = "receiver@e2e.test";

let user: Awaited<ReturnType<typeof createSignedInAccount>>;
let storageState: Awaited<ReturnType<APIRequestContext["storageState"]>>;
let address: string;
let token: string;

const subject = (name: string) => `${token} ${name}`;

test.beforeAll(async () => {
	test.setTimeout(300_000);
	token = uniqueToken("glasscompose");
	const admin = await apiContext(STORAGE_STATE);
	user = await createSignedInAccount(admin, `gc${token.slice(-8)}`);
	await admin.dispose();
	const { mailboxes } = (await (await user.api.get("/api/mailboxes")).json()) as {
		mailboxes: { id: string; localPart: string; hostname: string }[];
	};
	const mailbox = mailboxes.find((item) => item.id === user.mailboxId)!;
	address = `${mailbox.localPart}@${mailbox.hostname}`;
	storageState = await user.api.storageState();
});

test.afterAll(async () => {
	await user?.api.dispose();
});

async function openPage(
	browser: Browser,
	{ width = 1440, height = 900, phone = false, undoSeconds = 0 } = {},
): Promise<{ page: Page; errors: string[] }> {
	await setSendingSettings(user.api, { previewEnabled: false, undoSeconds });
	const context = await browser.newContext({
		storageState,
		viewport: { width, height },
		...(phone ? { isMobile: true, hasTouch: true } : {}),
	});
	// The account's choice wins over the browser's, so both are set.
	const saved = await user.api.patch("/api/settings/layout", { data: { layout: { inboxDesign: "glass" } } });
	expect(saved.ok(), await saved.text()).toBe(true);
	await context.addInitScript(() => localStorage.setItem("kite-inbox-design", "glass"));
	const page = await context.newPage();
	await suppressMailboxTour(page);
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => {
		// A mailbox without a picture answers 404 for it, which the browser reports as an error.
		if (message.type() === "error" && !message.location().url.includes("/avatar")) errors.push(message.text());
	});
	return { page, errors };
}

const composer = (page: Page) => page.getByRole("region", { name: "Compose message" });
const newMessage = (page: Page) => page.getByRole("button", { name: "Compose new email" });
const undoBars = (page: Page) => page.getByRole("status").filter({ hasText: /Sending in \d+s/ });
const bar = (page: Page, name: string) => undoBars(page).filter({ hasText: subject(name) });

async function openComposer(page: Page): Promise<Locator> {
	await newMessage(page).click();
	await expect(composer(page).getByLabel("Subject")).toBeEditable({ timeout: 60_000 });
	return composer(page);
}

async function write(page: Page, name: string, body = `Body of ${name}.`) {
	const sheet = composer(page);
	const to = sheet.getByLabel("To", { exact: true });
	await to.fill(RECIPIENT);
	await to.press("Enter");
	await expect(sheet.getByRole("button", { name: `Remove ${RECIPIENT}` })).toBeVisible();
	await sheet.getByLabel("Subject").fill(subject(name));
	await sheet.getByRole("textbox", { name: "Message body" }).fill(body);
}

const send = (page: Page) => composer(page).getByRole("button", { name: "Send", exact: true }).click();

type Draft = { id: string; subject: string | null; textBody: string | null };

async function draftsNamed(name: string): Promise<Draft[]> {
	const { drafts } = (await (await user.api.get("/api/drafts")).json()) as { drafts: Draft[] };
	return drafts.filter((draft) => draft.subject === subject(name));
}

async function createDraft(name: string) {
	const created = await user.api.post("/api/drafts", {
		data: {
			mailboxId: user.mailboxId,
			from: address,
			to: RECIPIENT,
			subject: subject(name),
			html: `<p>Draft of ${name}.</p>`,
		},
	});
	expect(created.ok(), await created.text()).toBe(true);
	return ((await created.json()) as { draft: { id: string } }).draft.id;
}

function overlaps(a: { x: number; y: number; width: number; height: number }, b: typeof a) {
	return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

test("two sends in a row each keep their own Undo, with no toast over them", async ({ browser }) => {
	test.setTimeout(150_000);
	const { page, errors } = await openPage(browser, { undoSeconds: 30 });
	await page.goto("/inbox");
	for (const name of ["first send", "second send"]) {
		await openComposer(page);
		await write(page, name);
		await expect(composer(page).getByText("Sending can be undone for 30 seconds.")).toBeVisible();
		await send(page);
		await expect(bar(page, name)).toBeVisible();
	}
	await expect(undoBars(page)).toHaveCount(2);

	await bar(page, "first send").getByRole("button", { name: "Undo" }).click();
	await expect(composer(page).getByLabel("Subject")).toHaveValue(subject("first send"));
	const toast = page.getByText("Sending undone");
	await expect(toast).toBeVisible();
	// The other send keeps its bar and its button, and the notice stands clear of it.
	const other = bar(page, "second send");
	await expect(other).toBeVisible();
	await expect(async () => {
		expect(overlaps((await toast.boundingBox())!, (await other.boundingBox())!)).toBe(false);
	}).toPass();
	await composer(page).getByRole("button", { name: "Delete draft" }).click();
	await expect(composer(page)).toHaveCount(0);

	await other.getByRole("button", { name: "Undo" }).click();
	await expect(composer(page).getByLabel("Subject")).toHaveValue(subject("second send"));
	await expect(undoBars(page)).toHaveCount(0);
	await composer(page).getByRole("button", { name: "Delete draft" }).click();
	await expect(composer(page)).toHaveCount(0);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("a draft being sent stays closed, a new message waits, and nothing typed is lost", async ({ browser }) => {
	test.setTimeout(150_000);
	const draftId = await createDraft("on its way");
	const { page, errors } = await openPage(browser, { undoSeconds: 30 });
	let release = () => {};
	const gate = new Promise<void>((resolve) => (release = resolve));
	await page.route("**/api/send", async (route) => {
		await gate;
		await route.continue();
	});
	// A draft's own address opens it in the composer.
	await page.goto(`/drafts/${draftId}`);
	await expect(composer(page).getByLabel("Subject")).toHaveValue(subject("on its way"), { timeout: 60_000 });
	await send(page);
	await expect(page.getByRole("status").filter({ hasText: "Sending…" })).toBeVisible();

	// The draft is not handed out again while it is on its way: what is typed into it would be deleted with it.
	const folders = page.getByRole("navigation").first();
	await folders.getByRole("link", { name: /^Inbox\b/ }).click();
	await expect(page).toHaveURL(/\/inbox$/);
	await folders.getByRole("link", { name: /^Drafts\b/ }).click();
	await page.getByRole("main").getByText(subject("on its way"), { exact: true }).click();
	await expect(page.getByText("This draft is on its way. Undo the send to edit it.")).toBeVisible();
	await expect(composer(page)).toHaveCount(0);
	await newMessage(page).click();
	await expect(page.getByText("Sending first. The new message opens if the send goes through.")).toBeVisible();

	release();
	await expect(bar(page, "on its way")).toBeVisible();
	// The message asked for meanwhile opens, empty, and the send that answered late does not close it.
	await expect(composer(page).getByLabel("Subject")).toHaveValue("");
	await write(page, "written meanwhile", "Newer text.");

	await bar(page, "on its way").getByRole("button", { name: "Undo" }).click();
	await expect(composer(page).getByLabel("Subject")).toHaveValue(subject("on its way"));
	await expect(composer(page).getByRole("textbox", { name: "Message body" })).toContainText("Draft of on its way.");
	await expect
		.poll(async () => (await draftsNamed("written meanwhile")).map((draft) => draft.textBody?.trim()))
		.toEqual(["Newer text."]);
	await composer(page).getByRole("button", { name: "Delete draft" }).click();
	await expect(composer(page)).toHaveCount(0);
	for (const draft of await draftsNamed("written meanwhile")) await user.api.delete(`/api/drafts/${draft.id}`);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("New message keeps the one being written; closing keeps a draft and discarding removes it", async ({
	browser,
}) => {
	test.setTimeout(150_000);
	const { page, errors } = await openPage(browser);
	await page.goto("/inbox");
	await openComposer(page);
	await write(page, "kept", "Half a thought.");
	await composer(page).getByRole("button", { name: "Minimize composer" }).click();
	await newMessage(page).click();
	await expect(composer(page)).toHaveCount(1);
	await expect(composer(page).getByRole("textbox", { name: "Message body" })).toBeFocused();
	await expect(composer(page).getByLabel("Subject")).toHaveValue(subject("kept"));
	await expect(page.getByText("Close this message to start another. It is kept in Drafts.")).toBeVisible();

	await composer(page).getByRole("button", { name: "Close composer" }).click();
	await expect(composer(page)).toHaveCount(0);
	await expect.poll(async () => (await draftsNamed("kept")).length).toBe(1);

	const [draft] = await draftsNamed("kept");
	await page.goto(`/drafts/${draft.id}`);
	await expect(composer(page).getByLabel("Subject")).toHaveValue(subject("kept"), { timeout: 60_000 });
	await composer(page).getByRole("button", { name: "Delete draft" }).click();
	await expect(composer(page)).toHaveCount(0);
	await expect.poll(async () => (await draftsNamed("kept")).length).toBe(0);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("an address problem is said under its field until the address changes", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await page.goto("/inbox");
	const sheet = await openComposer(page);
	// The subject is required by the browser itself, so it is filled before the addresses are checked.
	await sheet.getByLabel("Subject").fill(subject("address"));
	await sheet.getByRole("textbox", { name: "Message body" }).fill("Hello");
	await send(page);
	const problem = sheet.getByRole("alert");
	await expect(problem).toContainText("Add at least one recipient");
	await expect(problem).toContainText("A complete address looks like name@example.com.");
	const to = sheet.getByLabel("To", { exact: true });
	await expect(to).toBeFocused();
	await expect(to).toHaveAttribute("aria-invalid", "true");

	await to.fill("not-an-address");
	await to.press("Enter");
	await expect(problem).toHaveCount(0);
	await send(page);
	await expect(problem).toContainText('"not-an-address" is not a valid email address');
	await sheet.getByRole("button", { name: "Remove not-an-address" }).click();
	await expect(problem).toHaveCount(0);
	await sheet.getByRole("button", { name: "Delete draft" }).click();
	await expect(composer(page)).toHaveCount(0);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("a reply waiting out its undo window keeps its Undo when another message is started", async ({ browser }) => {
	test.setTimeout(150_000);
	const stored = await deliverInbound(user.api, {
		from: `"Reply Sender" <replies@outside.test>`,
		to: address,
		subject: subject("answered"),
		text: "Please answer.",
	});
	const { page, errors } = await openPage(browser, { undoSeconds: 30 });
	await page.goto(`/inbox/${stored.id}`);
	await page
		.locator(".glass-reply-row")
		.getByRole("button", { name: /^Reply to/ })
		.click({ timeout: 60_000 });
	const reply = composer(page).getByRole("textbox", { name: "Message body" });
	// The docked reply shows before its draft has loaded, and cannot be typed into until then.
	await expect(reply).toHaveAttribute("contenteditable", "true");
	await reply.fill("Answered.");
	await send(page);
	await expect(bar(page, "answered")).toBeVisible();

	await openComposer(page);
	await expect(bar(page, "answered")).toBeVisible();
	await composer(page).getByRole("button", { name: "Close composer" }).click();
	await bar(page, "answered").getByRole("button", { name: "Undo" }).click();
	await expect(composer(page).getByRole("textbox", { name: "Message body" })).toContainText("Answered.");
	await composer(page).getByRole("button", { name: "Delete draft" }).click();
	await expect(composer(page)).toHaveCount(0);
	expect(errors).toEqual([]);
	await page.context().close();
});

async function snoozedUntil(id: string): Promise<string | null> {
	const response = await user.api.get(`/api/messages/${id}`);
	expect(response.ok()).toBe(true);
	const body = (await response.json()) as { message?: { snoozedUntil: string | null }; snoozedUntil?: string | null };
	return (body.message ?? body).snoozedUntil ?? null;
}

test("snoozing offers Undo, which wakes the message or gives back its earlier time", async ({ browser }) => {
	test.setTimeout(150_000);
	const stored = await deliverInbound(user.api, {
		from: `"Snooze Sender" <snooze@outside.test>`,
		to: address,
		subject: subject("later"),
		text: "Later is fine.",
	});
	const { page, errors } = await openPage(browser);
	const row = page.locator(`[data-message-row="${stored.id}"]`);
	const snooze = async (preset: RegExp) => {
		await page
			.locator(".glass-reader-bar")
			.getByRole("button", { name: /^Snooze/ })
			.click();
		await page.getByRole("group", { name: "Snooze until" }).getByRole("button", { name: preset }).click();
	};
	const toast = page.getByRole("status").filter({ hasText: "Snoozed until" });

	await page.goto(`/inbox/${stored.id}`);
	await expect(row).toBeVisible({ timeout: 60_000 });
	await snooze(/^Tomorrow/);
	await expect(row).toHaveCount(0);
	await toast.getByRole("button", { name: "Undo" }).click();
	await expect(row).toBeVisible();
	await expect.poll(() => snoozedUntil(stored.id)).toBeNull();

	const earlier = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 3 * 86_400_000).toISOString();
	const set = await user.api.post(`/api/messages/${stored.id}/snooze`, { data: { snoozedUntil: earlier } });
	expect(set.ok()).toBe(true);
	await page.goto(`/snoozed/${stored.id}`);
	await expect(row).toBeVisible({ timeout: 60_000 });
	await snooze(/^Next month/);
	await expect.poll(() => snoozedUntil(stored.id)).not.toBe(earlier);
	await toast.getByRole("button", { name: "Undo" }).click();
	await expect.poll(() => snoozedUntil(stored.id)).toBe(earlier);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("? lists the glass keys beside the four read marks", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await page.goto("/inbox");
	await expect(newMessage(page)).toBeVisible({ timeout: 60_000 });
	const help = page.getByRole("dialog", { name: "Keyboard Shortcuts" });
	// The page can paint a moment before its keys are bound.
	await expect(async () => {
		await page.keyboard.press("?");
		await expect(help).toBeVisible({ timeout: 3_000 });
	}).toPass({ timeout: 30_000 });
	const star = help.getByText("Star or unstar email").locator("..");
	await expect(star.locator("kbd")).toHaveText("S");
	await expect(help.getByRole("heading", { name: "Read marks" })).toBeVisible();
	await expect(help.getByRole("listitem")).toHaveText(["Read.", "1 of 4 unread.", "2 of 4 unread.", "Unread."]);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("in a short window the fields scroll and Send stays on screen", async ({ browser }) => {
	const { page, errors } = await openPage(browser, { width: 844, height: 390 });
	await page.goto("/inbox");
	const sheet = await openComposer(page);
	await sheet.getByRole("button", { name: "Cc", exact: true }).click();
	await sheet.getByRole("button", { name: "Bcc", exact: true }).click();
	const sendButton = sheet.getByRole("button", { name: "Send", exact: true });
	await expect(sendButton).toBeInViewport({ ratio: 1 });
	const fields = sheet.locator("[data-compose-fields]");
	expect(await fields.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
	const field = sheet.getByLabel("Subject");
	await field.fill(subject("short"));
	await expect(field).toBeInViewport();
	await sheet.getByRole("textbox", { name: "Message body" }).fill("Typed on a phone held sideways.");
	await expect(sendButton).toBeInViewport({ ratio: 1 });
	await sheet.getByRole("button", { name: "Delete draft" }).click();
	await expect(composer(page)).toHaveCount(0);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("on a phone the sheet is the screen, and sending the open draft returns to the list", async ({ browser }) => {
	test.setTimeout(120_000);
	const draftId = await createDraft("phone send");
	const { page, errors } = await openPage(browser, { width: 390, height: 844, phone: true });
	await page.goto(`/drafts/${draftId}`);
	await expect(composer(page).getByLabel("Subject")).toHaveValue(subject("phone send"), { timeout: 60_000 });
	const box = (await composer(page).boundingBox())!;
	expect([box.x, box.y, box.width, box.height]).toEqual([0, 0, 390, 844]);
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
	await send(page);
	await expect(page).toHaveURL(/\/drafts$/);
	await expect(composer(page)).toHaveCount(0);
	expect(errors).toEqual([]);
	await page.context().close();
});
