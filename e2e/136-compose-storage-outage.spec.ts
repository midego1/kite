import {
	expect,
	test,
	type APIRequestContext,
	type Browser,
	type Locator,
	type Page,
	type Route,
} from "@playwright/test";
import { createSignedInAccount } from "./support/auto-read";
import { chooseWindowOption, dockedComposer } from "./support/composer";
import { STORAGE_STATE } from "./support/constants";
import {
	apiContext,
	deliverInbound,
	setSendingSettings,
	suppressMailboxTour,
	uniqueToken,
	waitForMessage,
	waitForStartupScreen,
} from "./support/helpers";

// Writing mail while the mail storage is away or does not answer: what is quoted without its formatting, what is not saved
// and what does not work until the draft is there is said on screen, and nothing that was typed is lost. The answers
// of a server without its storage are tests/reader-storage-outage.test.mjs; here the browser gets the same ones.

const TEXT_ONLY = "only the text of the original message is quoted";
const NOT_SAVED = "Your latest changes are not saved. They are only in this window.";

let user: Awaited<ReturnType<typeof createSignedInAccount>>;
let username: string;
let storageState: Awaited<ReturnType<APIRequestContext["storageState"]>>;

test.beforeAll(async () => {
	test.setTimeout(300_000);
	username = `so${uniqueToken("so").slice(-8)}`;
	const admin = await apiContext(STORAGE_STATE);
	user = await createSignedInAccount(admin, username);
	await admin.dispose();
	storageState = await user.api.storageState();
});

test.afterAll(async () => {
	await user?.api.dispose();
});

/** Every message in an answer as the server gives it while it cannot read the HTML from the storage. */
function withoutHtml(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutHtml);
	if (!value || typeof value !== "object") return value;
	const entries = Object.entries(value).map(([key, entry]) => [key, withoutHtml(entry)] as const);
	const message = Object.fromEntries(entries);
	return message.htmlBody ? { ...message, htmlBody: null, htmlBodyMissing: "unavailable" } : message;
}

const messageRoutes = /\/api\/messages\/[^/?]+(\/thread)?(\?.*)?$/;

async function storageAway(page: Page) {
	await page.route(messageRoutes, async (route) => {
		if (route.request().method() !== "GET") return route.fallback();
		const response = await route.fetch();
		if (!response.headers()["content-type"]?.includes("json")) return route.fulfill({ response });
		await route.fulfill({ response, json: withoutHtml(await response.json()) });
	});
}

async function receivedMail() {
	const subject = `Plan ${uniqueToken("outage")}`;
	await deliverInbound(user.api, {
		from: "Noor <noor@example.org>",
		to: `${username}@example.com`,
		subject,
		text: "The plan follows. Dinner is at eight.",
		html: "<p>The plan follows.</p><ul><li><b>Dinner</b> is at eight.</li></ul>",
	});
	return waitForMessage(user.api, subject);
}

for (const [design, kind] of [
	["classic", "Reply"],
	["glass", "Forward"],
] as const)
	test(`a ${kind.toLowerCase()} made while the storage is away says that its quote is text only, and Try again repairs it (${design})`, async ({
		browser,
	}) => {
		test.setTimeout(150_000);
		const saved = await user.api.patch("/api/settings/layout", { data: { layout: { inboxDesign: design } } });
		expect(saved.ok(), await saved.text()).toBe(true);
		const message = await receivedMail();
		const context = await browser.newContext({ storageState });
		await context.addInitScript((value) => localStorage.setItem("kite-inbox-design", value), design);
		const page = await context.newPage();
		await suppressMailboxTour(page);
		await storageAway(page);
		await page.goto(`/inbox/${message.id}`);
		await page
			.getByRole("main")
			.getByRole("button", { name: new RegExp(`^${kind}( \\(\\w\\))?$`) })
			.first()
			.click();

		const docked = dockedComposer(page);
		const body = docked.getByRole("textbox", { name: "Message body" });
		const notice = docked.getByRole("alert").filter({ hasText: TEXT_ONLY });
		await expect(notice).toBeVisible({ timeout: 60_000 });
		await body.click();
		await page.keyboard.type("Typed while it was away");

		// Still away: the notice stays and counts the tries, and so does what was typed.
		await notice.getByRole("button", { name: "Try again" }).click();
		await expect(notice).toContainText("Tried again, without success.");
		await notice.getByRole("button", { name: "Try again" }).click();
		await expect(notice).toContainText("Tried again 2 times, without success.");

		// Closed and opened again, the draft still knows.
		const stored = async () => {
			const { drafts } = (await (await user.api.get("/api/drafts")).json()) as {
				drafts: { id: string; subject: string; htmlBody: string | null }[];
			};
			return drafts.find(({ subject }) => subject.includes(message.subject ?? ""));
		};
		await expect.poll(async () => (await stored())?.htmlBody, { timeout: 30_000 }).toContain("Typed while it was away");
		const draft = await stored();
		await page.goto(`/drafts/${draft?.id}`);
		const reopened = page.locator("form[data-compose-sheet]");
		const later = reopened.getByRole("alert").filter({ hasText: TEXT_ONLY });
		await expect(later).toBeVisible({ timeout: 60_000 });

		await page.unroute(messageRoutes);
		await later.getByRole("button", { name: "Try again" }).click();
		await expect(later).toHaveCount(0);
		await expect(reopened.getByRole("textbox", { name: "Message body" })).toContainText("Typed while it was away");
		await reopened.getByRole("button", { name: "Show quoted text" }).click();
		await expect(reopened.locator("li b, li strong").filter({ hasText: "Dinner" })).toBeVisible();
		await expect.poll(async () => (await stored())?.htmlBody, { timeout: 30_000 }).toMatch(/<li[^>]*><b>Dinner<\/b>/);
		expect((await stored())?.htmlBody).toContain("Typed while it was away");
		expect((await stored())?.htmlBody).not.toContain("data-kite-text-only");
		await user.api.delete(`/api/drafts/${draft?.id}`);
		await context.close();
	});

test("a reply that is not saved says so, also in the title of its minimized window, until a save works", async ({
	browser,
}) => {
	test.setTimeout(150_000);
	const message = await receivedMail();
	const context = await browser.newContext({ storageState });
	const page = await context.newPage();
	await suppressMailboxTour(page);
	await page.goto(`/inbox/${message.id}`);
	await page.getByRole("main").getByRole("button", { name: "Reply (r)" }).first().click();
	await expect(dockedComposer(page)).toBeVisible({ timeout: 60_000 });
	const draftRoute = /\/api\/drafts(\/[^/?]+)?$/;
	const failSaves = () =>
		page.route(draftRoute, (route) =>
			["PATCH", "POST"].includes(route.request().method())
				? route.fulfill({ status: 503, json: { error: "Try later" } })
				: route.fallback(),
		);
	// The new window opens the stored draft, so it waits for a save that works.
	await failSaves();
	const docked = dockedComposer(page);
	const dockedBody = docked.getByRole("textbox", { name: "Message body" });
	// The recipient is there once the draft is loaded. toBeEditable also passes on the closed text box before that.
	await expect(docked.getByRole("button", { name: /^Remove .*noor@example\.org/ })).toBeVisible();
	await dockedBody.click();
	await page.keyboard.type("First words");
	await expect(dockedBody).toContainText("First words");
	await chooseWindowOption(docked, "Pop out composer");
	await expect(docked.getByRole("alert").filter({ hasText: NOT_SAVED })).toBeVisible();
	await expect(dockedBody).toContainText("First words");
	await page.unroute(draftRoute);
	await chooseWindowOption(docked, "Pop out composer");
	const popup = page.locator('[data-compose-sheet="popup"]');
	const body = popup.getByRole("textbox", { name: "Message body" });
	await expect(body).toContainText("First words");
	await expect(popup.getByText("Reply", { exact: true })).toBeVisible();

	await failSaves();
	await body.click();
	await page.keyboard.type("Not stored yet");
	const notice = popup.getByRole("alert").filter({ hasText: NOT_SAVED });
	await expect(notice).toBeVisible({ timeout: 30_000 });
	await popup.getByRole("button", { name: "Minimize composer" }).click();
	await expect(notice).toBeHidden();
	await expect(popup.getByText("Not saved", { exact: true })).toBeVisible();

	await popup.getByRole("button", { name: "Restore composer" }).click();
	await page.unroute(draftRoute);
	await notice.getByRole("button", { name: "Try again" }).click();
	await expect(notice).toHaveCount(0);
	await expect(popup.getByText("Reply", { exact: true })).toBeVisible();
	await expect(body).toContainText("Not stored yet");
	await context.close();
});

test("Write with Kite waits, like the fields, until the draft is there", async ({ browser }) => {
	test.setTimeout(120_000);
	const created = await user.api.post("/api/drafts", {
		data: {
			mailboxId: user.mailboxId,
			from: `${username}@example.com`,
			to: "sam@example.org",
			subject: "A stored draft",
			html: "<p>Stored text</p>",
		},
	});
	expect(created.ok(), await created.text()).toBe(true);
	const { draft } = (await created.json()) as { draft: { id: string } };
	const context = await browser.newContext({ storageState });
	const page = await context.newPage();
	await suppressMailboxTour(page);
	await page.route("**/api/agent/compose?*", (route) => route.fulfill({ json: { available: true } }));
	await page.route(`**/api/drafts/${draft.id}`, (route) =>
		route.fulfill({
			status: 503,
			json: { error: "The mail storage cannot be reached right now.", code: "BODY_UNAVAILABLE" },
		}),
	);
	await page.goto(`/drafts/${draft.id}`);
	const writer = page.getByRole("button", { name: "Write with Kite" });
	const notLoaded = page.getByRole("alert").filter({ hasText: "The mail storage cannot be reached" });
	await expect(notLoaded).toBeVisible({ timeout: 60_000 });
	await expect(writer).toBeDisabled();
	await page.unroute(`**/api/drafts/${draft.id}`);
	await notLoaded.getByRole("button", { name: "Try again" }).click();
	await expect(page.getByRole("textbox", { name: "Message body" })).toContainText("Stored text");
	await expect(writer).toBeEnabled();
	await user.api.delete(`/api/drafts/${draft.id}`);
	await context.close();
});

const draftRoute = /\/api\/drafts(\/[^/?]+)?$/;

/** Draft saves fail until the returned function is called. */
async function savesFail(page: Page) {
	await page.route(draftRoute, (route) =>
		["PATCH", "POST"].includes(route.request().method())
			? route.fulfill({ status: 503, json: { error: "Try later" } })
			: route.fallback(),
	);
	return () => page.unroute(draftRoute);
}

async function draftsHolding(words: string) {
	const { drafts } = (await (await user.api.get("/api/drafts")).json()) as {
		drafts: { id: string; htmlBody: string | null }[];
	};
	return drafts.filter((draft) => draft.htmlBody?.includes(words));
}

async function openPage(browser: Browser) {
	const context = await browser.newContext({ storageState });
	const page = await context.newPage();
	await suppressMailboxTour(page);
	return { context, page };
}

test("a reply opens with the text of the original when the storage never answers", async ({ browser }) => {
	test.setTimeout(150_000);
	const message = await receivedMail();
	const { context, page } = await openPage(browser);
	await storageAway(page);
	await page.goto(`/inbox/${message.id}`);
	const reply = page.getByRole("main").getByRole("button", { name: "Reply (r)" }).first();
	await expect(reply).toBeVisible({ timeout: 60_000 });
	// From here the message's own address takes the request and says nothing.
	await page.route(new RegExp(`/api/messages/${message.id}$`), () => {});
	const asked = Date.now();
	await reply.click();
	const docked = dockedComposer(page);
	await expect(docked.getByRole("alert").filter({ hasText: TEXT_ONLY })).toBeVisible({ timeout: 40_000 });
	expect(Date.now() - asked).toBeGreaterThan(9_000);
	await context.close();
});

test("a reply closed before a save that fails is said to be unsaved, and comes back with its words", async ({
	browser,
}) => {
	test.setTimeout(150_000);
	const message = await receivedMail();
	const { context, page } = await openPage(browser);
	await page.goto(`/inbox/${message.id}`);
	const reply = page.getByRole("main").getByRole("button", { name: "Reply (r)" }).first();
	await reply.click();
	const docked = dockedComposer(page);
	await expect(docked.getByRole("button", { name: /^Remove .*noor@example\.org/ })).toBeVisible({ timeout: 60_000 });
	const heal = await savesFail(page);
	const kept = page.getByRole("alert").filter({ hasText: "It is kept on this page only." });
	const body = docked.getByRole("textbox", { name: "Message body" });
	await body.click();
	await page.keyboard.type("The last words");
	await page.keyboard.press("Escape");
	await expect(docked).toHaveCount(0);
	await expect(kept).toBeVisible({ timeout: 30_000 });
	// Leaving the page asks first.
	const asks = () =>
		page.evaluate(() => {
			const event = new Event("beforeunload", { cancelable: true });
			window.dispatchEvent(event);
			return event.defaultPrevented;
		});
	expect(await asks()).toBe(true);

	// Resumed from the message while saving still fails: the words are there, not the older draft.
	await reply.click();
	await expect(body).toContainText("The last words", { timeout: 30_000 });
	await expect(kept).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(kept).toBeVisible({ timeout: 30_000 });

	await heal();
	await kept.getByRole("button", { name: "Open again" }).click();
	const popup = page.locator('[data-compose-sheet="popup"]');
	await expect(popup.getByRole("textbox", { name: "Message body" })).toContainText("The last words", {
		timeout: 30_000,
	});
	await expect(kept).toHaveCount(0);
	await expect.poll(async () => (await draftsHolding("The last words")).length, { timeout: 30_000 }).toBe(1);
	expect(await asks()).toBe(false);
	for (const draft of await draftsHolding("The last words")) await user.api.delete(`/api/drafts/${draft.id}`);
	await context.close();
});

test("a reply that could not be deleted is still looked after when it is closed", async ({ browser }) => {
	test.setTimeout(150_000);
	const message = await receivedMail();
	const { context, page } = await openPage(browser);
	await page.goto(`/inbox/${message.id}`);
	await page.getByRole("main").getByRole("button", { name: "Reply (r)" }).first().click();
	const docked = dockedComposer(page);
	await expect(docked.getByRole("button", { name: /^Remove .*noor@example\.org/ })).toBeVisible({ timeout: 60_000 });
	// Neither saving nor deleting reaches the server.
	await page.route(draftRoute, (route) =>
		["PATCH", "POST", "DELETE"].includes(route.request().method())
			? route.fulfill({ status: 503, json: { error: "Try later" } })
			: route.fallback(),
	);
	await docked.getByRole("textbox", { name: "Message body" }).click();
	await page.keyboard.type("Kept after all");
	await docked.getByRole("button", { name: "Delete draft" }).click();
	await expect(docked.getByRole("alert").filter({ hasText: NOT_SAVED })).toBeVisible({ timeout: 30_000 });
	await docked.getByRole("button", { name: "Close composer" }).click();
	const kept = page.getByRole("alert").filter({ hasText: "It is kept on this page only." });
	await expect(kept).toBeVisible({ timeout: 30_000 });
	await context.close();
});

test("new messages closed before their save fails are kept, each until it is opened or given up", async ({
	browser,
}) => {
	test.setTimeout(150_000);
	const { context, page } = await openPage(browser);
	await page.goto("/inbox");
	await expect(page.getByTestId("reading-pane-empty")).toBeVisible({ timeout: 60_000 });
	// Keys pressed under the startup screen are held.
	await waitForStartupScreen(page);
	const heal = await savesFail(page);
	const popup = page.locator('[data-compose-sheet="popup"]');
	const kept = page.getByRole("alert").filter({ hasText: "is not saved. It is kept on this page only." });
	for (const subject of ["First closed", "Second closed"]) {
		await page.keyboard.press("c");
		await popup.getByRole("textbox", { name: "Subject" }).fill(subject);
		await popup.getByRole("button", { name: "Close composer" }).click();
		await expect(kept.filter({ hasText: subject })).toBeVisible({ timeout: 30_000 });
	}
	await expect(kept).toHaveCount(2);

	await kept.filter({ hasText: "First closed" }).getByRole("button", { name: "Discard" }).click();
	await page.getByRole("alertdialog").getByRole("button", { name: "Discard" }).click();
	await expect(kept).toHaveCount(1);

	await kept.getByRole("button", { name: "Open again" }).click();
	await expect(popup.getByRole("textbox", { name: "Subject" })).toHaveValue("Second closed");
	await expect(kept).toHaveCount(0);
	// The composer saves what it was given back, and says when that fails.
	const unsaved = popup.getByRole("alert").filter({ hasText: NOT_SAVED });
	await expect(unsaved).toBeVisible({ timeout: 30_000 });
	await heal();
	await unsaved.getByRole("button", { name: "Try again" }).click();
	const stored = async () => {
		const { drafts } = (await (await user.api.get("/api/drafts")).json()) as {
			drafts: { id: string; subject: string }[];
		};
		return drafts.filter((draft) => draft.subject.endsWith(" closed"));
	};
	await expect.poll(async () => (await stored()).map((draft) => draft.subject)).toEqual(["Second closed"]);
	await user.api.delete(`/api/drafts/${(await stored())[0].id}`);
	await context.close();
});

test("after Undo the composer still says that its quote is text only, and keeps a changed quote", async ({
	browser,
}) => {
	test.setTimeout(200_000);
	await setSendingSettings(user.api, { previewEnabled: false, undoSeconds: 30 });
	const message = await receivedMail();
	const { context, page } = await openPage(browser);
	await storageAway(page);
	await page.goto(`/inbox/${message.id}`);
	await page.getByRole("main").getByRole("button", { name: "Reply (r)" }).first().click();
	const docked = dockedComposer(page);
	const notice = docked.getByRole("alert").filter({ hasText: TEXT_ONLY });
	await expect(notice).toBeVisible({ timeout: 60_000 });
	await docked.getByRole("textbox", { name: "Message body" }).click();
	await page.keyboard.type("Sent and taken back");
	const send = (scope: typeof docked) => scope.getByRole("button", { name: "Send", exact: true }).click();
	const undo = () => page.getByRole("button", { name: "Undo", exact: true }).click();
	await send(docked);
	await undo();
	await expect(notice).toBeVisible();

	// The floating composer reads the draft back from the server.
	await expect.poll(async () => (await draftsHolding("Sent and taken back")).length).toBe(1);
	const [draft] = await draftsHolding("Sent and taken back");
	await page.goto(`/drafts/${draft.id}`);
	const sheet = page.locator("form[data-compose-sheet]");
	const later = sheet.getByRole("alert").filter({ hasText: TEXT_ONLY });
	await expect(later.getByRole("button", { name: "Try again" })).toBeVisible({ timeout: 60_000 });
	await send(sheet);
	await undo();
	await expect(later.getByRole("button", { name: "Try again" })).toBeVisible({ timeout: 30_000 });

	// Another mail app answers inside the quote: it stays, and there is nothing to try.
	await page.goto("/inbox");
	const [again] = await draftsHolding("Sent and taken back");
	const changed = again.htmlBody?.replace("Dinner is at eight.", "Dinner is at eight.<br>Or at nine.");
	const saved = await user.api.patch(`/api/drafts/${again.id}`, {
		data: {
			mailboxId: user.mailboxId,
			from: `${username}@example.com`,
			to: "noor@example.org",
			subject: "Changed elsewhere",
			html: changed,
		},
	});
	expect(saved.ok(), await saved.text()).toBe(true);
	await page.goto(`/drafts/${again.id}`);
	const stays = sheet.getByRole("alert").filter({ hasText: "quoted text was changed" });
	await expect(stays).toBeVisible({ timeout: 60_000 });
	await expect(sheet.getByRole("button", { name: "Try again" })).toHaveCount(0);
	await stays.getByRole("button", { name: "Dismiss" }).click();
	await expect(stays).toHaveCount(0);
	await sheet.getByRole("button", { name: "Show quoted text" }).click();
	await expect(sheet.getByText("Or at nine.")).toBeVisible();
	await user.api.delete(`/api/drafts/${again.id}`);
	await setSendingSettings(user.api, { undoSeconds: 0 });
	await context.close();
});

/** Draft saves as the test says: through, refused, or never answered until `release` says how. */
async function draftSaves(page: Page) {
	const held: Route[] = [];
	const refuse = (route: Route) => route.fulfill({ status: 503, json: { error: "Try later" } });
	const saves = {
		mode: "pass" as "pass" | "fail" | "hold",
		async release(mode: "pass" | "fail") {
			saves.mode = mode;
			for (const route of held.splice(0)) await (mode === "fail" ? refuse(route) : route.continue());
		},
	};
	await page.route(draftRoute, async (route) => {
		if (!["PATCH", "POST"].includes(route.request().method()) || saves.mode === "pass") return route.fallback();
		if (saves.mode === "fail") return refuse(route);
		held.push(route);
	});
	return saves;
}

/** Whether leaving the page would ask first. */
const asksBeforeLeaving = (page: Page) =>
	page.evaluate(() => {
		const event = new Event("beforeunload", { cancelable: true });
		window.dispatchEvent(event);
		return event.defaultPrevented;
	});

async function dockedReply(page: Page) {
	const message = await receivedMail();
	await page.goto(`/inbox/${message.id}`);
	const reply = page.getByRole("main").getByRole("button", { name: "Reply (r)" }).first();
	await reply.click();
	const docked = dockedComposer(page);
	await expect(docked.getByRole("button", { name: /^Remove .*noor@example\.org/ })).toBeVisible({ timeout: 60_000 });
	return { reply, docked, body: docked.getByRole("textbox", { name: "Message body" }) };
}

const keptNotice = (page: Page) => page.getByRole("alert").filter({ hasText: "It is kept on this page only." });

async function typeAtEnd(page: Page, body: Locator, words: string) {
	await body.click();
	await page.keyboard.press("Control+End");
	await page.keyboard.type(words);
}

test("a reply opened again while its closing save is under way has the last words, and keeps them all", async ({
	browser,
}) => {
	test.setTimeout(150_000);
	const { context, page } = await openPage(browser);
	const { reply, docked, body } = await dockedReply(page);
	const saves = await draftSaves(page);
	saves.mode = "hold";
	await typeAtEnd(page, body, "Alpha words.");
	await page.keyboard.press("Escape");
	await expect(docked).toHaveCount(0);
	// Nothing has failed, so nothing is said yet.
	await expect(keptNotice(page)).toHaveCount(0);
	await reply.click();
	await expect(body).toContainText("Alpha words.", { timeout: 30_000 });

	await saves.release("fail");
	await typeAtEnd(page, body, " Omega words.");
	await page.keyboard.press("Escape");
	await expect(keptNotice(page)).toHaveCount(1, { timeout: 30_000 });
	await saves.release("pass");
	await keptNotice(page).getByRole("button", { name: "Open again" }).click();
	const popup = page.locator('[data-compose-sheet="popup"]');
	const given = popup.getByRole("textbox", { name: "Message body" });
	await expect(given).toContainText("Alpha words.", { timeout: 30_000 });
	await expect(given).toContainText("Omega words.");
	await expect.poll(async () => (await draftsHolding("Omega words.")).length, { timeout: 30_000 }).toBe(1);
	const [stored] = await draftsHolding("Omega words.");
	expect(stored.htmlBody).toContain("Alpha words.");
	await user.api.delete(`/api/drafts/${stored.id}`);
	await context.close();
});

test("a save that hangs is said, and leaving asks from the first key", async ({ browser }) => {
	test.setTimeout(150_000);
	const { context, page } = await openPage(browser);
	const { docked, body } = await dockedReply(page);
	const saves = await draftSaves(page);
	expect(await asksBeforeLeaving(page)).toBe(false);
	saves.mode = "hold";
	await typeAtEnd(page, body, "Waiting words.");
	// Before the save has even begun.
	expect(await asksBeforeLeaving(page)).toBe(true);
	await expect(docked.getByRole("alert").filter({ hasText: NOT_SAVED })).toBeVisible({ timeout: 30_000 });
	await page.keyboard.press("Escape");
	await expect(docked).toHaveCount(0);
	expect(await asksBeforeLeaving(page)).toBe(true);
	await expect(keptNotice(page)).toBeVisible({ timeout: 30_000 });
	await saves.release("pass");
	// The save arrives after all, and there is nothing left to say.
	await expect(keptNotice(page)).toHaveCount(0, { timeout: 30_000 });
	await expect.poll(() => asksBeforeLeaving(page)).toBe(false);
	for (const draft of await draftsHolding("Waiting words.")) await user.api.delete(`/api/drafts/${draft.id}`);
	await context.close();
});

for (const { design, width, direction } of [
	{ design: "glass", width: 390, direction: "ltr" },
	{ design: "glass", width: 390, direction: "rtl" },
	{ design: "glass", width: 600, direction: "ltr" },
	{ design: "classic", width: 390, direction: "ltr" },
] as const)
	test(`the kept notice is not over a full-screen composer (${design}, ${width} wide, ${direction})`, async ({
		browser,
	}) => {
		test.setTimeout(150_000);
		const layout = { inboxDesign: design, interfaceDirection: direction };
		const saved = await user.api.patch("/api/settings/layout", { data: { layout } });
		expect(saved.ok(), await saved.text()).toBe(true);
		const context = await browser.newContext({ storageState, viewport: { width, height: 844 }, hasTouch: true });
		await context.addInitScript(
			(chosen) => {
				localStorage.setItem("kite-inbox-design", chosen.inboxDesign);
				localStorage.setItem("kite-interface-direction", chosen.interfaceDirection);
			},
			{ ...layout },
		);
		const page = await context.newPage();
		await suppressMailboxTour(page);
		await page.goto("/inbox");
		await waitForStartupScreen(page);
		const saves = await draftSaves(page);
		saves.mode = "fail";
		const popup = page.locator('[data-compose-sheet="popup"]');
		const kept = keptNotice(page);
		await page.keyboard.press("c");
		await popup.getByRole("textbox", { name: "Subject" }).fill("Closed on a phone");
		await popup.getByRole("button", { name: "Close composer" }).click();
		await expect(kept).toBeVisible({ timeout: 30_000 });
		await page.keyboard.press("c");
		await expect(popup).toBeVisible();
		await expect(kept).toBeHidden();
		await popup.getByRole("textbox", { name: "Subject" }).fill("Open on the phone");
		const unsaved = popup.getByRole("alert").filter({ hasText: NOT_SAVED });
		await expect(unsaved).toBeVisible({ timeout: 30_000 });
		// A trial click fails when anything lies over the control.
		for (const control of [
			popup.getByRole("button", { name: "Close composer" }),
			popup.getByRole("button", { name: "Minimize composer" }),
			popup.getByRole("button", { name: "Window options" }),
			unsaved.getByRole("button", { name: "Try again" }),
		])
			await control.click({ trial: true, timeout: 10_000 });
		await popup.getByRole("button", { name: "Close composer" }).click();
		await expect(kept).toHaveCount(2, { timeout: 30_000 });
		await expect(kept.first()).toBeVisible();
		for (const name of ["Open again", "Discard"]) {
			const box = await kept.first().getByRole("button", { name }).boundingBox();
			expect(box?.height, name).toBeGreaterThanOrEqual(40);
		}
		await user.api.patch("/api/settings/layout", {
			data: { layout: { inboxDesign: "classic", interfaceDirection: "auto" } },
		});
		await context.close();
	});

test("the focus goes into the text after Open again, and back where it was after Discard and closing", async ({
	browser,
}) => {
	test.setTimeout(150_000);
	const { context, page } = await openPage(browser);
	await page.goto("/inbox");
	await expect(page.getByTestId("reading-pane-empty")).toBeVisible({ timeout: 60_000 });
	await waitForStartupScreen(page);
	const saves = await draftSaves(page);
	saves.mode = "fail";
	const popup = page.locator('[data-compose-sheet="popup"]');
	const kept = keptNotice(page);
	for (const subject of ["To give up", "To open"]) {
		await page.keyboard.press("c");
		await popup.getByRole("textbox", { name: "Subject" }).fill(subject);
		await popup.getByRole("button", { name: "Close composer" }).click();
		await expect(kept.filter({ hasText: subject })).toBeVisible({ timeout: 30_000 });
	}
	const before = page.getByRole("link", { name: /^Sent/ }).first();
	const press = async (subject: string, name: string) => {
		await before.focus();
		await kept.filter({ hasText: subject }).getByRole("button", { name }).focus();
		await page.keyboard.press("Enter");
	};

	await press("To give up", "Discard");
	await page.getByRole("alertdialog").getByRole("button", { name: "Discard" }).click();
	await expect(kept).toHaveCount(1);
	await expect(before).toBeFocused();

	await press("To open", "Open again");
	await expect(popup.getByRole("textbox", { name: "Message body" })).toBeFocused();
	await popup.getByRole("button", { name: "Close composer" }).click();
	await expect(popup).toHaveCount(0);
	await expect(before).toBeFocused();
	await context.close();
});

test("a draft nobody changed is not said to be unsaved when its mailbox has a signature", async ({ browser }) => {
	test.setTimeout(150_000);
	const created = await user.api.post("/api/drafts", {
		data: {
			mailboxId: user.mailboxId,
			from: `${username}@example.com`,
			to: "sam@example.org",
			subject: "Untouched",
			html: "<p>Untouched text</p>",
		},
	});
	expect(created.ok(), await created.text()).toBe(true);
	const { draft } = (await created.json()) as { draft: { id: string } };
	const mailbox = `/api/mailboxes/${user.mailboxId}`;
	expect((await user.api.patch(mailbox, { data: { signature: "Sent from the harbour" } })).ok()).toBe(true);
	const { context, page } = await openPage(browser);
	const saves = await draftSaves(page);
	saves.mode = "fail";
	await page.goto(`/drafts/${draft.id}`);
	const sheet = page.locator("form[data-compose-sheet]");
	await expect(sheet.locator("[data-kite-signature]")).toContainText("Sent from the harbour", { timeout: 60_000 });
	await sheet.getByRole("button", { name: "Close composer" }).click();
	await expect(sheet).toHaveCount(0);
	// A message that is kept for certain, closed afterwards: once it is said, the draft before it would have been too.
	const popup = page.locator('[data-compose-sheet="popup"]');
	await page.keyboard.press("c");
	await popup.getByRole("textbox", { name: "Subject" }).fill("Closed after it");
	await popup.getByRole("button", { name: "Close composer" }).click();
	await expect(keptNotice(page).filter({ hasText: "Closed after it" })).toBeVisible({ timeout: 30_000 });
	await expect(keptNotice(page)).toHaveCount(1);
	await user.api.patch(mailbox, { data: { signature: "" } });
	await user.api.delete(`/api/drafts/${draft.id}`);
	await context.close();
});

test("a draft deleted elsewhere says so, without a Try again that could never work", async ({ browser }) => {
	test.setTimeout(150_000);
	const { context, page } = await openPage(browser);
	const { docked, body } = await dockedReply(page);
	await typeAtEnd(page, body, "Soon gone.");
	await expect.poll(async () => (await draftsHolding("Soon gone.")).length, { timeout: 30_000 }).toBe(1);
	const [draft] = await draftsHolding("Soon gone.");
	expect((await user.api.delete(`/api/drafts/${draft.id}`)).ok()).toBe(true);
	await typeAtEnd(page, body, " Written afterwards.");
	const notice = docked.getByRole("alert").filter({ hasText: "was deleted or sent somewhere else" });
	await expect(notice).toBeVisible({ timeout: 30_000 });
	await expect(notice.getByRole("button", { name: "Try again" })).toHaveCount(0);
	await context.close();
});
