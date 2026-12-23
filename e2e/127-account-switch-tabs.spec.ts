import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { BASE_URL, DOMAIN, STORAGE_STATE } from "./support/constants";
import { AUTO_READ_ACCOUNT_PASSWORD, createSignedInAccount } from "./support/auto-read";
import {
	apiContext,
	askOneByOne,
	deliverInbound,
	retireAccount,
	signIn,
	uniqueToken,
	waitForHydration,
} from "./support/helpers";

/**
 * Two tabs of one browser share the session cookie (src/lib/auth/tab-account.ts). When one signs in, switches or signs
 * out, the other loads itself again as whoever is signed in now, unless something is unfinished in it: then it keeps
 * its page, sends nothing, and goes on once its own account is back.
 */

const SESSION_KEY = "kite-session-user";

// These tests sign in and out on their own, so they must not share (and revoke) the suite's admin session.
test.use({ storageState: { cookies: [], origins: [] } });

const token = uniqueToken("tabs").toLowerCase();
const first = { username: `one-${token}`, id: "", api: null as APIRequestContext | null };
const second = { username: `two-${token}`, id: "", api: null as APIRequestContext | null };
const mine = `First user's ${token}`;
const theirs = `Second user's ${token}`;
let admin: APIRequestContext;

test.beforeAll(async () => {
	admin = await apiContext(STORAGE_STATE);
	for (const account of [first, second]) {
		const created = await createSignedInAccount(admin, account.username);
		account.id = created.id;
		account.api = created.api;
		// The tour would cover the tabs these tests open by themselves.
		const dismissed = await created.api.patch("/api/settings/layout", {
			data: { layout: { mailboxTourDismissed: true } },
		});
		expect(dismissed.ok(), await dismissed.text()).toBe(true);
	}
	const from = "sender@elsewhere.example";
	await deliverInbound(first.api!, { from, to: `${first.username}@${DOMAIN}`, subject: mine, text: "One." });
	await deliverInbound(second.api!, { from, to: `${second.username}@${DOMAIN}`, subject: theirs, text: "Two." });
});

test.afterAll(async () => {
	for (const account of [first, second]) {
		if (account.id) await retireAccount(admin, account.id, account.username);
		await account.api?.dispose();
	}
	await admin.dispose();
});

const row = (page: Page, subject: string) => page.locator("[data-message-row]").filter({ hasText: subject });
const sessionUser = (page: Page) => page.evaluate((key) => localStorage.getItem(key), SESSION_KEY);
const notice = (page: Page) => page.getByRole("alertdialog");
const accountMenu = (page: Page) => page.getByRole("button", { name: "Open account menu" });

async function signInFirst(page: Page) {
	await signIn(page, `${first.username}@${DOMAIN}`, AUTO_READ_ACCOUNT_PASSWORD);
	await expect(row(page, mine)).toBeVisible({ timeout: 30_000 });
}

/** "Add account" in this tab: the second user signs in over the first. */
async function signInSecond(page: Page) {
	await page.goto("/login?add=1");
	await waitForHydration(page);
	await page.getByLabel("Email").fill(`${second.username}@${DOMAIN}`);
	await page.getByLabel("Password").fill(AUTO_READ_ACCOUNT_PASSWORD);
	await page.getByRole("button", { name: "Sign in", exact: true }).click();
	await expect(row(page, theirs)).toBeVisible({ timeout: 30_000 });
}

/**
 * How often the tab loaded itself again for another account (src/lib/auth/tab-account.ts keeps the times). Not the
 * page's loads, because the dev server may load a page again for reasons of its own.
 */
const accountReloads = (page: Page) =>
	page.evaluate(() => (JSON.parse(sessionStorage.getItem("kite-account-reloads") ?? "[]") as number[]).length);

/** The tab shows the second user alone, in its list and its account menu. */
async function showsSecond(page: Page) {
	await expect(row(page, theirs)).toBeVisible({ timeout: 30_000 });
	await expect(accountMenu(page)).toContainText(second.username);
	await expect(row(page, mine)).toHaveCount(0);
	expect(await page.locator("body").innerText()).not.toContain(first.username);
}

/** Writes a new message without its last words saved or sent. */
async function writeDraft(page: Page, subject: string) {
	await page.getByRole("button", { name: "Compose new email", exact: true }).click();
	const field = page.locator("[data-compose-sheet]").getByPlaceholder("Subject");
	await field.fill(subject);
	return field;
}

async function draftsOf(api: APIRequestContext) {
	const response = await api.get("/api/messages?status=draft&direction=outbound");
	expect(response.ok()).toBe(true);
	return JSON.stringify(await response.json());
}

test("a completed switch in one tab makes the other tab the new account's", async ({ page, context }) => {
	await signInFirst(page);
	// Another tab is on a message of the first user, which the second cannot open.
	const reading = await context.newPage();
	await reading.goto("/inbox");
	await row(reading, mine).click();
	await expect(reading).toHaveURL(/\/inbox\/msg_/);

	const other = await context.newPage();
	await signInSecond(other);

	await showsSecond(page);
	await expect(reading).toHaveURL(/\/inbox$/, { timeout: 30_000 });
	await showsSecond(reading);
	// Settled: neither tab loads itself again, whatever they announce to each other.
	await page.evaluate(() => window.dispatchEvent(new CustomEvent("kite:messages-changed")));
	await page.waitForTimeout(3_000);
	expect(await accountReloads(page)).toBe(1);
	expect(await accountReloads(reading)).toBe(1);
	expect(await accountReloads(other)).toBe(0);
	await showsSecond(page);
	await showsSecond(other);
	expect(await sessionUser(page)).toBe(second.id);
});

test("a half-finished switch is noticed at the next request, and the session key is corrected", async ({
	page,
	context,
}) => {
	await signInFirst(page);
	// The first user keeps mail in this browser; the second never chose that.
	await page.evaluate((id) => localStorage.setItem("kite-local-mail", id), first.id);
	const idle = await context.newPage();
	await idle.goto("/settings/inbox");
	await expect(idle.getByRole("switch", { name: "Keep mail in this browser" })).toBeChecked();
	let loadedAgain = false;
	page.on("domcontentloaded", () => (loadedAgain = true));

	// The switching tab got its new cookie and closed before it wrote the session key.
	await context.addCookies((await second.api!.storageState()).cookies);
	expect(await sessionUser(page)).toBe(first.id);
	const answers: string[] = [];
	page.on("response", async (response) => {
		if (!loadedAgain && new URL(response.url()).pathname === "/api/messages")
			answers.push(await response.text().catch(() => ""));
	});
	await page.evaluate(() => window.dispatchEvent(new CustomEvent("kite:messages-changed")));

	await showsSecond(page);
	// The running page was refused the second user's mail rather than given it under the first one's name.
	expect(answers.join()).not.toContain(theirs);
	expect(await sessionUser(page)).toBe(second.id);
	// The tab that asked for nothing heard of it through the corrected key.
	await expect(idle.getByRole("switch", { name: "Keep mail in this browser" })).not.toBeChecked({ timeout: 30_000 });
	await page.waitForTimeout(2_000);
	expect(await accountReloads(page)).toBe(1);
});

test("a page loaded after a half-finished switch corrects the session key without loading twice", async ({
	page,
	context,
}) => {
	await signInFirst(page);
	await page.evaluate((id) => localStorage.setItem("kite-local-mail", id), first.id);
	await page.goto("about:blank");
	await context.addCookies((await second.api!.storageState()).cookies);
	await page.goto("/settings/inbox");
	const toggle = page.getByRole("switch", { name: "Keep mail in this browser" });
	await expect(toggle).toBeVisible({ timeout: 30_000 });
	await expect.poll(() => sessionUser(page)).toBe(second.id);
	await expect(toggle).not.toBeChecked();
	await page.waitForTimeout(1_500);
	expect(await accountReloads(page)).toBe(0);
});

test("the Inbox loaded after a half-finished switch shows the new account, also with mail kept in this browser", async ({
	page,
	context,
}) => {
	await signInFirst(page);
	await page.goto("/settings/inbox");
	await page.getByRole("switch", { name: "Keep mail in this browser" }).click();
	await page.goto("/inbox");
	await expect(row(page, mine)).toBeVisible({ timeout: 30_000 });
	const firstMailbox = await page.evaluate(() => localStorage.getItem("selected-mailbox-id"));
	expect(firstMailbox).toBeTruthy();
	// Longer than the copy waits before it writes; then the page starts from it.
	await page.waitForTimeout(1_500);
	await page.goto("about:blank");
	await context.addCookies((await second.api!.storageState()).cookies);

	// The page never asks for the first user's mail in the second one's name.
	const mixed: string[] = [];
	page.on("request", (request) => {
		if (request.headers()["x-kite-expected-user"] === second.id && request.url().includes(firstMailbox!))
			mixed.push(request.url());
	});
	await page.goto("/inbox");
	await showsSecond(page);
	expect(await sessionUser(page)).toBe(second.id);
	await page.waitForTimeout(1_500);
	await showsSecond(page);
	expect(mixed).toEqual([]);
	expect(await accountReloads(page)).toBe(0);
});

test("a message opened before the server's first word leaves no address behind for the new account", async ({
	page,
	context,
}) => {
	await signInFirst(page);
	await page.goto("/settings/inbox");
	await page.getByRole("switch", { name: "Keep mail in this browser" }).click();
	await page.goto("/inbox");
	await expect(row(page, mine)).toBeVisible({ timeout: 30_000 });
	await page.waitForTimeout(1_500);
	await page.goto("about:blank");
	await context.addCookies((await second.api!.storageState()).cookies);

	// The server's answers are held until the first user's message was opened from the kept list.
	let answer: () => void = () => {};
	const held = new Promise<void>((resolve) => (answer = resolve));
	await page.route(
		(url) => url.pathname.startsWith("/api/"),
		async (route) => {
			await held;
			await route.fallback();
		},
	);
	await askOneByOne(page);
	await page.goto("/inbox");
	await row(page, mine).click();
	await expect(page).toHaveURL(/\/inbox\/msg_/);
	answer();
	await showsSecond(page);
	await expect(page).toHaveURL(/\/inbox$/);
	await expect(page.getByText(/not found/i)).toHaveCount(0);
	expect(await accountReloads(page)).toBe(0);
});

test("an unsent draft survives a switch in another tab and is saved only for its own account", async ({
	page,
	context,
}) => {
	const subject = `Unsent ${token}`;
	await signInFirst(page);
	const field = await writeDraft(page, subject);
	await expect.poll(() => draftsOf(first.api!), { timeout: 15_000 }).toContain(subject);

	// The second user signs in, and no tab has heard of it when the last words are written: nothing of them reaches
	// the server as the second user, nor is it sent.
	const login = await context.request.post("/api/auth/login", {
		headers: { Origin: BASE_URL },
		data: { email: `${second.username}@${DOMAIN}`, password: AUTO_READ_ACCOUNT_PASSWORD },
	});
	expect(login.ok(), await login.text()).toBe(true);
	await field.fill(`${subject} and more`);
	await expect(notice(page)).toContainText("Another account is signed in now");
	await expect(notice(page)).toContainText(first.username);
	const other = await context.newPage();
	await signInSecond(other);
	await page.waitForTimeout(2_000);
	await expect(field).toHaveValue(`${subject} and more`);
	await expect(row(page, theirs)).toHaveCount(0);
	expect(await draftsOf(second.api!)).not.toContain(subject);
	expect(await draftsOf(first.api!)).not.toContain(`${subject} and more`);

	// Back to the first user: this tab goes on where it was, and the other one follows.
	await notice(page)
		.getByRole("button", { name: `Go back to ${first.username}@${DOMAIN}` })
		.click();
	await expect(notice(page)).toHaveCount(0);
	await expect(field).toHaveValue(`${subject} and more`);
	await expect.poll(() => draftsOf(first.api!), { timeout: 15_000 }).toContain(`${subject} and more`);
	expect(await accountReloads(page)).toBe(0);
	await expect(row(other, mine)).toBeVisible({ timeout: 30_000 });
	await expect(row(other, theirs)).toHaveCount(0);
});

test("signing out in another tab takes this one to sign-in, but not away from an unsent draft", async ({
	page,
	context,
}) => {
	const subject = `Left open ${token}`;
	await signInFirst(page);
	const writing = await context.newPage();
	await writing.goto("/inbox");
	await expect(row(writing, mine)).toBeVisible({ timeout: 30_000 });
	const field = await writeDraft(writing, subject);
	const other = await context.newPage();
	await other.goto("/inbox");
	await accountMenu(other).click();
	await other.getByRole("button", { name: "Sign out" }).click();
	await expect(other).toHaveURL(/\/login/);

	await expect(page).toHaveURL(/\/login/, { timeout: 30_000 });
	await expect(notice(writing)).toContainText("You are signed out");
	await expect(field).toHaveValue(subject);

	// Signing in again elsewhere brings the tab back as it was.
	await signInFirst(other);
	await expect(notice(writing)).toHaveCount(0);
	await field.fill(`${subject}, finished`);
	await expect.poll(() => draftsOf(first.api!), { timeout: 15_000 }).toContain(`${subject}, finished`);

	// Given up on purpose, the draft's tab loads whoever is signed in.
	await signInSecond(other);
	await notice(writing).getByRole("button", { name: "Discard and continue" }).click();
	await showsSecond(writing);
});

test("the server neither answers nor signs out another account than the page shows", async () => {
	const headers = { "X-Kite-Expected-User": first.id };
	for (const path of ["/api/messages", "/api/mailboxes", "/api/auth/me"])
		expect((await second.api!.get(path, { headers })).status(), path).toBe(401);
	expect((await second.api!.post("/api/auth/logout", { headers })).status()).toBe(409);
	expect((await second.api!.get("/api/auth/me", { headers: { "X-Kite-Expected-User": second.id } })).ok()).toBe(true);
});
