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
import { dockedComposer } from "./support/composer";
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
import { openPalette } from "./support/module-flows";
import { paletteCommand } from "./support/palette-commands";

// Writing mail while something else happens to it: a send that does not get away, the same draft in two tabs, a draft
// that is deleted elsewhere and a reply that comes late. Every order of events is in tests/closed-composer-order.test.mjs.

let user: Awaited<ReturnType<typeof createSignedInAccount>>;
let username: string;
let storageState: Awaited<ReturnType<APIRequestContext["storageState"]>>;

test.beforeAll(async () => {
	test.setTimeout(300_000);
	username = `tv${uniqueToken("tv").slice(-8)}`;
	const admin = await apiContext(STORAGE_STATE);
	user = await createSignedInAccount(admin, username);
	await admin.dispose();
	storageState = await user.api.storageState();
	await setSendingSettings(user.api, { previewEnabled: false, undoSeconds: 0 });
});

test.afterAll(async () => {
	await user?.api.dispose();
});

const draftRoute = /\/api\/drafts(\/[^/?]+)?$/;

async function openPage(browser: Browser) {
	const context = await browser.newContext({ storageState });
	const page = await context.newPage();
	await suppressMailboxTour(page);
	return { context, page };
}

async function storedDraft(subject: string, text: string) {
	const created = await user.api.post("/api/drafts", {
		data: {
			mailboxId: user.mailboxId,
			from: `${username}@example.com`,
			to: "noor@example.org",
			subject,
			html: `<p>${text}</p>`,
			text,
		},
	});
	expect(created.ok(), await created.text()).toBe(true);
	return ((await created.json()) as { draft: { id: string } }).draft.id;
}

type Stored = { id: string; subject: string; htmlBody: string | null; attachments?: { filename: string }[] };

async function drafts(subject: string) {
	const list = (await (await user.api.get("/api/drafts")).json()) as { drafts: Stored[] };
	return list.drafts.filter((draft) => draft.subject === subject);
}

const popupOf = (page: Page) => page.locator("form[data-compose-sheet]");
const bodyOf = (page: Page) => popupOf(page).getByRole("textbox", { name: "Message body" });

async function openDraft(page: Page, id: string, text: string) {
	await page.goto(`/drafts/${id}`);
	await expect(bodyOf(page)).toContainText(text, { timeout: 60_000 });
}

/** Types at the end of the text. */
async function add(page: Page, words: string) {
	await bodyOf(page).click();
	await page.keyboard.press("ControlOrMeta+End");
	await page.keyboard.type(words);
}

const leavingAsks = (page: Page) =>
	page.evaluate(() => {
		const event = new Event("beforeunload", { cancelable: true });
		window.dispatchEvent(event);
		return event.defaultPrevented;
	});

test("a message sent while its save hangs is said not to be sent after closing, and comes back when it is refused", async ({
	browser,
}) => {
	test.setTimeout(150_000);
	const subject = `Slow ${uniqueToken("send")}`;
	const { context, page } = await openPage(browser);
	await page.goto("/inbox");
	await expect(page.getByTestId("reading-pane-empty")).toBeVisible({ timeout: 60_000 });
	await waitForStartupScreen(page);
	const saves: Route[] = [];
	await page.route(draftRoute, (route) =>
		route.request().method() === "POST" ? void saves.push(route) : route.fallback(),
	);
	const sends: Route[] = [];
	await page.route("**/api/send", (route) => void sends.push(route));
	await page.keyboard.press("c");
	const popup = popupOf(page);
	const to = popup.getByLabel("To", { exact: true });
	await to.fill("noor@example.org");
	await to.press("Enter");
	await popup.getByRole("textbox", { name: "Subject" }).fill(subject);
	await add(page, "The words of a slow send");
	await expect.poll(() => saves.length).toBe(1);

	await popup.getByRole("button", { name: "Send", exact: true }).click();
	expect(await leavingAsks(page)).toBe(true);
	await popup.getByRole("button", { name: "Close composer" }).click();
	await expect(page.getByRole("status").filter({ hasText: `“${subject}” has not been sent yet.` })).toBeVisible();
	expect(await leavingAsks(page)).toBe(true);

	// The send goes on without the save, and is refused.
	await expect.poll(() => sends.length, { timeout: 30_000 }).toBe(1);
	await sends[0].fulfill({ status: 403, json: { error: "Sending is off" } });
	const refused = page.getByRole("alert").filter({ hasText: `“${subject}” was not sent (Sending is off).` });
	await expect(refused).toBeVisible();
	await refused.getByRole("button", { name: "Open again" }).click();
	await expect(bodyOf(page)).toContainText("The words of a slow send");
	await expect(refused).toHaveCount(0);
	expect(sends).toHaveLength(1);
	await context.close();
});

/**
 * Adds a file whose upload is held, which holds the send as well: what is typed after the click, in place of the last
 * `erase` letters, is not in it.
 */
async function sendWithFileUnderWay(page: Page, composer: Locator, words: string, erase = 0) {
	const uploads: Route[] = [];
	await page.route(/\/api\/drafts\/[^/]+\/attachments$/, (route) => void uploads.push(route));
	const sends: Route[] = [];
	await page.route("**/api/send", (route) => void sends.push(route));
	await composer
		.locator('input[type="file"]')
		.first()
		.setInputFiles({ name: "agenda.txt", mimeType: "text/plain", buffer: Buffer.from("Agenda") });
	await expect.poll(() => uploads.length, { timeout: 30_000 }).toBe(1);
	await composer.getByRole("button", { name: "Send", exact: true }).click();
	const body = composer.getByRole("textbox", { name: "Message body" });
	await body.click();
	await page.keyboard.press("ControlOrMeta+End");
	for (let letter = 0; letter < erase; letter += 1) await page.keyboard.press("Backspace");
	await page.keyboard.type(words);
	await expect(body).toContainText(words.trim());
	expect(sends).toHaveLength(0);
	return { uploads, sends };
}

for (const { closes, docked } of [
	{ closes: "the cross", docked: false },
	{ closes: "Escape in a docked reply", docked: true },
]) {
	test(`what is typed after Send is kept beside the message that was sent, closed with ${closes}`, async ({
		browser,
	}) => {
		test.setTimeout(150_000);
		const topic = `Afterthought ${uniqueToken("later")}`;
		const subject = docked ? `Re: ${topic}` : topic;
		const { context, page } = await openPage(browser);
		const composer = docked ? dockedComposer(page) : popupOf(page);
		// In the reply a word becomes a piece of itself, which was not sent either.
		const later = docked ? "The words that go here" : "One more thing.";
		if (docked) {
			await deliverInbound(user.api, {
				from: "Noor <noor@example.org>",
				to: `${username}@example.com`,
				subject,
				text: "Are you coming?",
			});
			await page.goto(`/inbox/${(await waitForMessage(user.api, subject)).id}`);
			const reply = page.getByRole("main").getByRole("button", { name: "Reply (r)" }).first();
			await expect(reply).toBeVisible({ timeout: 60_000 });
			await waitForStartupScreen(page);
			await reply.click();
			await expect(composer.getByRole("textbox", { name: "Message body" })).toBeFocused();
			await page.keyboard.type("The words that go there");
		} else await openDraft(page, await storedDraft(subject, "The words that go out."), "The words that go out.");

		const { uploads, sends } = docked
			? await sendWithFileUnderWay(page, composer, "here", "there".length)
			: await sendWithFileUnderWay(page, composer, ` ${later}`);
		if (docked) await page.keyboard.press("Escape");
		else await composer.getByRole("button", { name: "Close composer" }).click();
		await expect(page.getByRole("status").filter({ hasText: `“${subject}” has not been sent yet.` })).toBeVisible();
		await uploads[0].continue();
		await expect.poll(() => sends.length, { timeout: 30_000 }).toBe(1);
		expect(sends[0].request().postDataBuffer()?.toString()).not.toContain(later);
		await sends[0].continue();

		const kept = page.getByRole("alert").filter({ hasText: `What you changed in “${subject}” after you clicked Send` });
		await expect(kept).toBeVisible({ timeout: 30_000 });
		await expect.poll(async () => (await drafts(subject)).length, { timeout: 30_000 }).toBe(0);
		expect(await leavingAsks(page)).toBe(true);
		await page.unroute(/\/api\/drafts\/[^/]+\/attachments$/);
		await kept.getByRole("button", { name: "Open again" }).click();
		await expect(bodyOf(page)).toContainText(later);
		await expect(kept).toHaveCount(0);
		await expect.poll(async () => (await drafts(subject)).length, { timeout: 30_000 }).toBe(1);
		const [draft] = await drafts(subject);
		expect(draft.htmlBody).toContain(later);
		await expect(popupOf(page).getByText("agenda.txt").first()).toBeVisible();
		await expect.poll(() => leavingAsks(page), { timeout: 30_000 }).toBe(false);
		expect(sends).toHaveLength(1);
		await user.api.delete(`/api/drafts/${draft.id}`);
		await context.close();
	});
}

test("on a phone what is typed after Send is in the composer again when the message is refused", async ({
	browser,
}) => {
	test.setTimeout(150_000);
	const subject = `Refused ${uniqueToken("later")}`;
	const id = await storedDraft(subject, "The words that go out.");
	const { context, page } = await openPage(browser);
	await page.setViewportSize({ width: 390, height: 844 });
	await openDraft(page, id, "The words that go out.");
	const { uploads, sends } = await sendWithFileUnderWay(page, popupOf(page), " One more thing.");
	await uploads[0].continue();
	await expect.poll(() => sends.length, { timeout: 30_000 }).toBe(1);
	await sends[0].fulfill({ status: 403, json: { error: "Sending is off" } });
	await expect(bodyOf(page)).toBeVisible();
	await expect(bodyOf(page)).toContainText("One more thing.");
	await expect(bodyOf(page)).toContainText("The words that go out.");
	await expect(page.getByRole("alert").filter({ hasText: "after you clicked Send" })).toHaveCount(0);
	await expect
		.poll(async () => (await drafts(subject))[0]?.htmlBody ?? "", { timeout: 30_000 })
		.toContain("One more thing.");
	expect(await drafts(subject)).toHaveLength(1);
	expect(sends).toHaveLength(1);
	await user.api.delete(`/api/drafts/${id}`);
	await context.close();
});

test("a draft changed in another tab is not saved over until one of the two versions is chosen", async ({
	browser,
}) => {
	test.setTimeout(150_000);
	const subject = `Two tabs ${uniqueToken("draft")}`;
	const id = await storedDraft(subject, "As it was.");
	const { context, page: first } = await openPage(browser);
	const second = await context.newPage();
	await suppressMailboxTour(second);
	await openDraft(first, id, "As it was.");
	await openDraft(second, id, "As it was.");
	const stored = async () => (await drafts(subject))[0]?.htmlBody ?? "";
	const changed = (page: Page) => popupOf(page).getByRole("alert").filter({ hasText: "changed somewhere else" });
	const answer = (page: Page, name: string) => page.getByRole("alertdialog").getByRole("button", { name }).click();

	await add(second, " From the second tab.");
	await expect.poll(stored, { timeout: 30_000 }).toContain("From the second tab.");
	await add(first, " From the first tab.");
	await expect(changed(first)).toBeVisible({ timeout: 30_000 });
	expect(await stored()).toContain("From the second tab.");
	expect(await stored()).not.toContain("From the first tab.");
	expect(await leavingAsks(first)).toBe(true);

	// Whatever is answered, the next keys go into the text: on the page `c` would open an empty composer in its place.
	await changed(first).getByRole("button", { name: "Keep mine" }).click();
	await expect(first.getByRole("alertdialog")).toBeVisible();
	await first.keyboard.press("Escape");
	await expect(bodyOf(first)).toBeFocused();
	await first.keyboard.type("could be c");
	await expect(bodyOf(first)).toContainText("could be c");
	expect(await stored()).not.toContain("could be c");

	await changed(first).getByRole("button", { name: "Show the other one" }).click();
	await answer(first, "Show the other one");
	await expect(bodyOf(first)).toContainText("From the second tab.");
	await expect(bodyOf(first)).not.toContainText("From the first tab.");
	await expect(changed(first)).toHaveCount(0);

	// And the other way round.
	await expect(bodyOf(first)).toBeFocused();
	await first.keyboard.type("Once more.");
	await expect(bodyOf(first)).toContainText(/From the second tab\.\s*Once more\./);
	await expect.poll(stored, { timeout: 30_000 }).toContain("Once more.");
	await add(second, " This one stays.");
	await expect(changed(second)).toBeVisible({ timeout: 30_000 });
	await changed(second).getByRole("button", { name: "Keep mine" }).click();
	await answer(second, "Keep mine");
	await expect.poll(stored, { timeout: 30_000 }).toContain("This one stays.");
	expect(await stored()).not.toContain("Once more.");
	await expect(changed(second)).toHaveCount(0);
	await expect(bodyOf(second)).toBeFocused();
	await second.keyboard.type("chosen");
	await expect.poll(stored, { timeout: 30_000 }).toContain("chosen");
	await user.api.delete(`/api/drafts/${id}`);
	await context.close();
});

test("a draft deleted elsewhere is saved as a new one, with the file that was added here", async ({ browser }) => {
	test.setTimeout(150_000);
	const subject = `Deleted ${uniqueToken("draft")}`;
	const id = await storedDraft(subject, "Still needed.");
	const { context, page } = await openPage(browser);
	await openDraft(page, id, "Still needed.");
	const popup = popupOf(page);
	await popup
		.locator('input[type="file"]')
		.first()
		.setInputFiles({ name: "agenda.txt", mimeType: "text/plain", buffer: Buffer.from("Agenda") });
	const files = async (draftId: string) =>
		((await (await user.api.get(`/api/drafts/${draftId}`)).json()) as { draft?: Stored }).draft?.attachments?.map(
			({ filename }) => filename,
		);
	await expect.poll(() => files(id), { timeout: 30_000 }).toEqual(["agenda.txt"]);
	expect((await user.api.delete(`/api/drafts/${id}`)).ok()).toBe(true);

	await add(page, " And more.");
	const gone = popup.getByRole("alert").filter({ hasText: "deleted or sent somewhere else" });
	await expect(gone).toBeVisible({ timeout: 30_000 });
	await gone.getByRole("button", { name: "Save as a new draft" }).click();
	await expect(gone).toHaveCount(0);
	await expect.poll(async () => (await drafts(subject)).length, { timeout: 30_000 }).toBe(1);
	const [saved] = await drafts(subject);
	expect(saved.id).not.toBe(id);
	expect(saved.htmlBody).toContain("And more.");
	await expect.poll(() => files(saved.id), { timeout: 30_000 }).toEqual(["agenda.txt"]);
	await expect.poll(() => leavingAsks(page)).toBe(false);
	await user.api.delete(`/api/drafts/${saved.id}`);
	await context.close();
});

test("a reply that comes late does not open over a message started meanwhile, and leaves no draft", async ({
	browser,
}) => {
	test.setTimeout(150_000);
	const subject = `Plan ${uniqueToken("late")}`;
	await deliverInbound(user.api, {
		from: "Noor <noor@example.org>",
		to: `${username}@example.com`,
		subject,
		text: "Dinner is at eight.",
	});
	const message = await waitForMessage(user.api, subject);
	const { context, page } = await openPage(browser);
	await page.goto(`/inbox/${message.id}`);
	const reply = page.getByRole("main").getByRole("button", { name: "Reply (r)" }).first();
	await expect(reply).toBeVisible({ timeout: 60_000 });
	await waitForStartupScreen(page);
	let letGo = () => {};
	const held = new Promise<void>((resolve) => (letGo = resolve));
	await page.route(draftRoute, async (route) => {
		const { inReplyTo, subject: named } = (route.request().postDataJSON() ?? {}) as Record<string, string>;
		if (route.request().method() === "POST" && (inReplyTo || named?.startsWith("Re:"))) await held;
		await route.fallback();
	});
	await reply.click();
	await page.keyboard.press("c");
	const own = page.locator('[data-compose-sheet="popup"]');
	await own.getByRole("textbox", { name: "Subject" }).fill("Written meanwhile");
	const dropped = page.waitForResponse(
		(response) => response.request().method() === "DELETE" && draftRoute.test(new URL(response.url()).pathname),
	);
	letGo();
	expect((await dropped).ok()).toBe(true);
	await expect(dockedComposer(page)).toHaveCount(0);
	await expect(own.getByRole("textbox", { name: "Subject" })).toHaveValue("Written meanwhile");
	expect(await drafts(`Re: ${subject}`)).toHaveLength(0);
	await expect.poll(async () => (await drafts("Written meanwhile")).length, { timeout: 30_000 }).toBe(1);
	await user.api.delete(`/api/drafts/${(await drafts("Written meanwhile"))[0].id}`);
	await context.close();
});

test("on a phone a reply that waits for a send does not open over a note that is being written", async ({
	browser,
}) => {
	test.setTimeout(150_000);
	const subject = `Lunch ${uniqueToken("wait")}`;
	await deliverInbound(user.api, {
		from: "Noor <noor@example.org>",
		to: `${username}@example.com`,
		subject,
		text: "Shall we have lunch?",
	});
	const message = await waitForMessage(user.api, subject);
	const { context, page } = await openPage(browser);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto(`/inbox/${message.id}`);
	await expect(page.getByRole("heading", { name: subject })).toBeVisible({ timeout: 60_000 });
	await waitForStartupScreen(page);
	let letGo = () => {};
	const held = new Promise<void>((resolve) => (letGo = resolve));
	await page.route("**/api/send", async (route) => {
		await held;
		await route.continue();
	});
	const composer = page.locator('[data-compose-sheet="popup"]');
	await page.keyboard.press("r");
	await expect(bodyOf(page)).toBeFocused({ timeout: 30_000 });
	await page.keyboard.type("Yes, at noon.");
	await composer.getByRole("button", { name: "Send", exact: true }).click();
	await expect(composer).toBeHidden();

	await page.keyboard.press("r");
	await expect(page.getByText("unless you go on with something else")).toBeVisible({ timeout: 30_000 });
	await openPalette(page);
	await paletteCommand(page, "Add a note").click();
	const note = page.getByRole("region", { name: "Notes" }).getByRole("textbox", { name: "Write a note" });
	await expect(note).toBeFocused();
	await page.keyboard.type("Noor likes ");
	const dropped = page.waitForResponse(
		(response) => response.request().method() === "DELETE" && draftRoute.test(new URL(response.url()).pathname),
	);
	const sent = page.waitForResponse("**/api/send");
	letGo();
	expect((await sent).ok()).toBe(true);
	expect((await dropped).ok()).toBe(true);
	await expect(note).toBeFocused();
	await page.keyboard.type("soup.");
	await expect(note).toHaveValue("Noor likes soup.");
	await expect(composer).toHaveCount(0);
	await expect.poll(async () => (await drafts(`Re: ${subject}`)).length, { timeout: 30_000 }).toBe(0);
	await context.close();
});

for (const { kind, said } of [
	{ kind: "refused", said: (subject: string) => `“${subject}” was not sent (Sending is off).` },
	{ kind: "lost", said: (subject: string) => `It is not known whether “${subject}” was sent. Look in Sent` },
] as const) {
	test(`a reply left while it is being sent is looked after when its answer is ${kind}`, async ({ browser }) => {
		test.setTimeout(150_000);
		const subject = `Question ${uniqueToken(kind)}`;
		await deliverInbound(user.api, {
			from: "Noor <noor@example.org>",
			to: `${username}@example.com`,
			subject,
			text: "Are you coming?",
		});
		const message = await waitForMessage(user.api, subject);
		const { context, page } = await openPage(browser);
		await page.goto(`/inbox/${message.id}`);
		const reply = page.getByRole("main").getByRole("button", { name: "Reply (r)" }).first();
		await expect(reply).toBeVisible({ timeout: 60_000 });
		await waitForStartupScreen(page);
		const sends: Route[] = [];
		await page.route("**/api/send", (route) => void sends.push(route));
		await reply.click();
		const body = dockedComposer(page).getByRole("textbox", { name: "Message body" });
		await expect(body).toBeFocused();
		// Sent at once, before any save has these words.
		await page.keyboard.type("Typed just before Send");
		await dockedComposer(page).getByRole("button", { name: "Send", exact: true }).click();
		await expect.poll(() => sends.length, { timeout: 30_000 }).toBe(1);
		const waiting = page.getByRole("status").filter({ hasText: `“Re: ${subject}” has not been sent yet.` });
		await expect(waiting).toHaveCount(0);
		await page
			.getByRole("navigation")
			.first()
			.getByRole("link", { name: /^Inbox\b/ })
			.click();
		await expect(page).toHaveURL(/\/inbox$/);
		await expect(waiting).toBeVisible();

		if (kind === "refused") await sends[0].fulfill({ status: 403, json: { error: "Sending is off" } });
		else {
			// The server sends it, and its answer never arrives.
			expect((await sends[0].fetch()).ok()).toBe(true);
			await sends[0].abort("connectionreset");
		}
		const notice = page.getByRole("alert").filter({ hasText: said(`Re: ${subject}`) });
		await expect(notice).toBeVisible();
		await expect(waiting).toHaveCount(0);
		await notice.getByRole("button", { name: "Open again" }).click();
		await expect(bodyOf(page)).toContainText("Typed just before Send");
		await expect(notice).toHaveCount(0);
		expect(sends).toHaveLength(1);
		await context.close();
	});
}
