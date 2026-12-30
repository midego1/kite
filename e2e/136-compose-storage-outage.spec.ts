import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { createSignedInAccount } from "./support/auto-read";
import { chooseWindowOption, dockedComposer } from "./support/composer";
import { STORAGE_STATE } from "./support/constants";
import { apiContext, deliverInbound, suppressMailboxTour, uniqueToken, waitForMessage } from "./support/helpers";

// Writing mail while the mail storage is away for a moment: what is quoted without its formatting, what is not saved and
// what does not work until the draft is there is said in the composer, and nothing that was typed is lost. The answers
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

		// Still away: the notice stays, and so does what was typed.
		await notice.getByRole("button", { name: "Try again" }).click();
		await expect(page.getByText("The mail storage still cannot be reached. Try again in a moment.")).toBeVisible();
		await expect(notice).toBeVisible();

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
