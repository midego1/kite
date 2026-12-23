import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { DOMAIN, STORAGE_STATE } from "./support/constants";
import {
	AUTO_READ_ACCOUNT_PASSWORD,
	createSharedMailbox,
	createSignedInAccount,
	shareMailbox,
} from "./support/auto-read";
import {
	apiContext,
	deliverInbound,
	retireAccount,
	signIn,
	uniqueToken,
	waitForHydration,
	waitForStartupScreen,
} from "./support/helpers";

/**
 * Mail kept in this browser (src/lib/local-copy/local-copy-utils.ts): a setting that is off by default. With it on,
 * the session, the mailboxes, the first page of the lists and the counts are kept in IndexedDB, a reload draws them
 * before any request is answered, and the server's answers then replace them. Turning it off, signing out and
 * another account signing in remove the copy.
 */

const DB = "kite-local-mail";
const SETTING_KEY = "kite-local-mail";
const KEPT_KEY = "kite-local-mail-kept";
const SWITCH = "Keep mail in this browser";

type Row = { user: string; url: string; body: unknown };

/** The rows of the copy, or null when this browser has no such database. Never creates it. */
function copyRows(page: Page): Promise<Row[] | null> {
	return page.evaluate(async (name) => {
		const databases = await indexedDB.databases();
		if (!databases.some((database) => database.name === name)) return null;
		return new Promise<Row[]>((resolve, reject) => {
			const open = indexedDB.open(name);
			open.onerror = () => reject(open.error);
			open.onsuccess = () => {
				const db = open.result;
				if (!db.objectStoreNames.contains("answers")) {
					db.close();
					resolve([]);
					return;
				}
				const all = db.transaction("answers").objectStore("answers").getAll();
				all.onsuccess = () => {
					db.close();
					resolve((all.result as Row[]).map(({ user, url, body }) => ({ user, url, body })));
				};
			};
		});
	}, DB);
}

/** Whether this page load read the copy before the app started. */
const readAtStart = (page: Page) =>
	page.evaluate(() => (window as unknown as { __kiteLocal?: unknown }).__kiteLocal != null);

const stored = (page: Page, key: string) => page.evaluate((name) => localStorage.getItem(name), key);

function row(page: Page, subject: string) {
	return page.locator("[data-message-row]").filter({ hasText: subject });
}

async function turnOn(page: Page) {
	await page.goto("/settings/inbox");
	const toggle = page.getByRole("switch", { name: SWITCH });
	await expect(toggle).not.toBeChecked();
	await toggle.click();
	await expect(toggle).toBeChecked();
}

/** Waits until the copy holds the session, the mailboxes, a list with `subject` and counts. */
async function copyHolds(page: Page, subject: string) {
	await expect
		.poll(
			async () => {
				const rows = (await copyRows(page)) ?? [];
				const urls = rows.map((kept) => kept.url);
				const lists = rows.filter((kept) => kept.url.startsWith("/api/messages?"));
				return (
					urls.includes("/api/auth/me") &&
					urls.includes("/api/mailboxes") &&
					urls.some((url) => url.startsWith("/api/messages/counts")) &&
					lists.some((kept) => JSON.stringify(kept.body).includes(subject))
				);
			},
			{ timeout: 20_000 },
		)
		.toBe(true);
}

test("off by default: a visit, a reload and the settings page write nothing to IndexedDB", async ({ page }) => {
	await page.goto("/inbox");
	await expect(page.locator("[data-message-row]").first()).toBeVisible({ timeout: 30_000 });
	await page.reload();
	await expect(page.locator("[data-message-row]").first()).toBeVisible({ timeout: 30_000 });
	// Longer than the copy waits before it writes.
	await page.waitForTimeout(1500);
	expect(await copyRows(page)).toBeNull();
	expect(await stored(page, SETTING_KEY)).toBeNull();
	expect(await stored(page, KEPT_KEY)).toBeNull();
	expect(await readAtStart(page)).toBe(false);

	await page.goto("/settings/inbox");
	await expect(page.getByRole("switch", { name: SWITCH })).not.toBeChecked();
	await expect(page.getByText("Leave it off on a computer you share.")).toBeVisible();
	expect(await copyRows(page)).toBeNull();
});

test.describe("with mail kept in this browser", () => {
	// These tests sign in and out on their own, so they must not share (and revoke) the suite's admin session.
	test.use({ storageState: { cookies: [], origins: [] } });

	const token = uniqueToken("copy").toLowerCase();
	const first = { username: `first-${token}`, id: "", api: null as APIRequestContext | null };
	const second = { username: `second-${token}`, id: "", api: null as APIRequestContext | null };
	const kept = `Kept ${token}`;
	const leaving = `Leaving ${token}`;
	const arriving = `Arriving ${token}`;
	const others = `Other user's ${token}`;
	let admin: APIRequestContext;
	let leavingId = "";

	test.beforeAll(async () => {
		admin = await apiContext(STORAGE_STATE);
		for (const account of [first, second]) {
			const created = await createSignedInAccount(admin, account.username);
			account.id = created.id;
			account.api = created.api;
		}
		const from = "sender@elsewhere.example";
		await deliverInbound(first.api!, { from, to: `${first.username}@${DOMAIN}`, subject: kept, text: "One." });
		leavingId = (
			await deliverInbound(first.api!, { from, to: `${first.username}@${DOMAIN}`, subject: leaving, text: "Two." })
		).id;
		await deliverInbound(second.api!, { from, to: `${second.username}@${DOMAIN}`, subject: others, text: "Three." });
	});

	test.afterAll(async () => {
		for (const account of [first, second]) {
			if (account.id) await retireAccount(admin, account.id, account.username);
			await account.api?.dispose();
		}
		await admin.dispose();
	});

	async function signInFirst(page: Page) {
		await signIn(page, `${first.username}@${DOMAIN}`, AUTO_READ_ACCOUNT_PASSWORD);
		await expect(page).toHaveURL(/\/inbox/);
		await expect(row(page, kept)).toBeVisible({ timeout: 30_000 });
	}

	/** "Add account": another user signs in over the one signed in, in the same browser. */
	async function signInOver(page: Page, username: string) {
		await page.goto("/login?add=1");
		await waitForHydration(page);
		await page.getByLabel("Email").fill(`${username}@${DOMAIN}`);
		await page.getByLabel("Password").fill(AUTO_READ_ACCOUNT_PASSWORD);
		await page.getByRole("button", { name: "Sign in", exact: true }).click();
		await expect(page).toHaveURL(/\/inbox/);
	}

	test("a reload draws the last list before any request is answered, the server then corrects it, and turning it off or signing out removes it", async ({
		page,
	}) => {
		const errors: string[] = [];
		page.on("pageerror", (error) => errors.push(error.message));
		await signInFirst(page);
		await turnOn(page);
		expect(await stored(page, SETTING_KEY)).toBe(first.id);

		await page.goto("/inbox");
		await expect(row(page, leaving)).toBeVisible({ timeout: 30_000 });
		// The realtime connection's first notice asks for the list once more; the copy holds a list throughout.
		await page.waitForLoadState("networkidle");
		await copyHolds(page, leaving);
		const rows = (await copyRows(page))!;
		// Only this user's rows, only the four kinds of answer, and no message body.
		expect(rows.every((item) => item.user === first.id)).toBe(true);
		for (const { url } of rows) expect(url).toMatch(/^\/api\/(auth\/me|mailboxes|messages(\/counts)?(\?.*)?)$/);
		expect(JSON.stringify(rows)).not.toContain("htmlBody");
		expect(JSON.stringify(rows)).not.toContain("textBody");

		// While the tab is away the mailbox changes: one message leaves the Inbox and a new one arrives.
		await page.goto("about:blank");
		const trashed = await first.api!.post("/api/messages/bulk", {
			data: { messageIds: [leavingId], action: "trash" },
		});
		expect(trashed.ok(), await trashed.text()).toBe(true);
		await deliverInbound(first.api!, {
			from: "sender@elsewhere.example",
			to: `${first.username}@${DOMAIN}`,
			subject: arriving,
			text: "Four.",
		});

		// Every request to the server is held: what is on screen until they are let go came from the copy alone.
		let release = () => {};
		const gate = new Promise<void>((resolve) => (release = resolve));
		let held = 0;
		let answered = 0;
		// Only the app's own API: the dev server also serves source files whose paths hold "/api/".
		const toServer = (url: URL) => url.pathname.startsWith("/api/");
		await page.route(toServer, async (route) => {
			held += 1;
			await gate;
			answered += 1;
			await route.continue().catch(() => {});
		});
		await page.goto("/inbox");
		await expect(row(page, kept)).toBeVisible({ timeout: 30_000 });
		await expect(row(page, leaving)).toBeVisible();
		await expect(row(page, arriving)).toHaveCount(0);
		// The startup screen has stepped aside, the rail's Inbox count is there, and nothing was answered.
		await waitForStartupScreen(page);
		await expect(page.getByRole("button", { name: "Compose new email", exact: true })).toBeVisible();
		expect(held).toBeGreaterThan(0);
		expect(answered).toBe(0);

		// The server's answers replace the copy's: the message that left is gone, the new one is there, and the
		// startup screen does not come back.
		release();
		await expect(row(page, arriving)).toBeVisible({ timeout: 30_000 });
		await expect(row(page, leaving)).toHaveCount(0);
		await expect(row(page, kept)).toBeVisible();
		await expect(page.locator("[data-loading-overlay]")).toHaveCSS("opacity", "0");
		await page.unroute(toServer);
		// ... and the copy now holds what the server said.
		await copyHolds(page, arriving);
		const lists = ((await copyRows(page)) ?? []).filter((item) => item.url.startsWith("/api/messages?"));
		expect(JSON.stringify(lists)).not.toContain(leaving);

		// Turning the setting off removes the copy at once, and nothing is written after it.
		await page.goto("/settings/inbox");
		const toggle = page.getByRole("switch", { name: SWITCH });
		await expect(toggle).toBeChecked();
		await toggle.click();
		await expect(toggle).not.toBeChecked();
		await expect.poll(() => copyRows(page)).toBeNull();
		expect(await stored(page, SETTING_KEY)).toBeNull();
		await expect.poll(() => stored(page, KEPT_KEY)).toBeNull();
		await page.goto("/inbox");
		await expect(row(page, arriving)).toBeVisible({ timeout: 30_000 });
		await page.waitForTimeout(1500);
		expect(await copyRows(page)).toBeNull();

		// On again, then sign out: IndexedDB is left empty.
		await turnOn(page);
		await page.goto("/inbox");
		await expect(row(page, arriving)).toBeVisible({ timeout: 30_000 });
		await copyHolds(page, arriving);
		await page.getByRole("button", { name: "Open account menu" }).click();
		await page.getByRole("button", { name: "Sign out" }).click();
		await expect(page).toHaveURL(/\/login/);
		await expect.poll(() => copyRows(page)).toBeNull();
		await expect.poll(() => stored(page, KEPT_KEY)).toBeNull();
		// Signed out, a mail view reads nothing and goes to sign-in.
		await page.goto("/inbox");
		await expect(page).toHaveURL(/\/login/);
		expect(await readAtStart(page)).toBe(false);
		expect(await copyRows(page)).toBeNull();
		expect(errors).toEqual([]);
	});

	test("the keys work on the copied list until a session check fails, and a saved setting holds at the next start", async ({
		page,
	}) => {
		test.setTimeout(150_000);
		const isApi = (url: URL) => url.pathname.startsWith("/api/");
		await signInFirst(page);
		await turnOn(page);
		await page.goto("/inbox");
		await expect(row(page, kept)).toBeVisible({ timeout: 30_000 });
		await copyHolds(page, kept);
		await page.goto("about:blank");

		/** Opens the inbox with every request held, so all it shows and knows is the copy's. */
		const startHeld = async (session: "fails" | "answers") => {
			let release = () => {};
			const gate = new Promise<void>((resolve) => (release = resolve));
			await page.route(isApi, async (route) => {
				await gate;
				const { pathname } = new URL(route.request().url());
				if (session === "fails" && pathname === "/api/start") await route.fulfill({ json: { parts: [] } });
				else if (session === "fails" && pathname === "/api/auth/me") await route.fulfill({ status: 503, body: "{}" });
				else await route.continue().catch(() => {});
			});
			await page.goto("/inbox");
			await expect(page.getByRole("button", { name: "Compose new email", exact: true })).toBeVisible({
				timeout: 30_000,
			});
			await waitForStartupScreen(page);
			return release;
		};

		// Keys on in the copy: they work before any answer, and no longer once the check behind it has failed.
		const fail = await startHeld("fails");
		await expect(row(page, kept)).toBeVisible();
		await page.keyboard.press("j");
		await expect(page.locator("[data-message-row] a:focus")).toHaveCount(1);
		await page.keyboard.press("?");
		await expect(page.getByRole("dialog")).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		const failed = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/auth/me");
		fail();
		expect((await failed).status()).toBe(503);
		await page.waitForTimeout(500);
		await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
		await page.keyboard.press("j");
		await page.waitForTimeout(500);
		await expect(page.locator("[data-message-row] a:focus")).toHaveCount(0);
		await page.unrouteAll({ behavior: "ignoreErrors" });

		// Turned off in Settings, and the page closes before any later session answer could reach the copy.
		await page.goto("/settings/inbox");
		const toggle = page.getByRole("switch", { name: "Enable keyboard shortcuts" });
		await expect(toggle).toBeChecked();
		await page.route("**/api/auth/me", () => undefined);
		const saved = page.waitForResponse((response) => response.url().endsWith("/api/settings/shortcuts"));
		await toggle.click();
		expect((await saved).ok()).toBe(true);
		await page.goto("about:blank");
		await page.unrouteAll({ behavior: "ignoreErrors" });
		const answer = await startHeld("answers");
		// The session row still says on. (The list may be gone: a change to mail drops it on pages that show none.)
		const session = ((await copyRows(page)) ?? []).find((item) => item.url === "/api/auth/me");
		expect(JSON.stringify(session?.body)).toContain('"keyboardShortcutsEnabled":true');
		await page.keyboard.press("?");
		await page.waitForTimeout(500);
		await expect(page.getByRole("dialog")).toHaveCount(0);
		answer();
		await page.unrouteAll({ behavior: "ignoreErrors" });
		const restored = await first.api!.patch("/api/settings/shortcuts", { data: { enabled: true } });
		expect(restored.ok()).toBe(true);
	});

	test("a start-up answer that waited while another tab switched the account is not kept or shown as the other user's", async ({
		page,
		context,
	}) => {
		test.setTimeout(150_000);
		// The second user keeps mail in this browser; then the first signs in over them.
		await signIn(page, `${second.username}@${DOMAIN}`, AUTO_READ_ACCOUNT_PASSWORD);
		await expect(row(page, others)).toBeVisible({ timeout: 30_000 });
		await turnOn(page);
		await signInOver(page, first.username);
		await expect(row(page, kept)).toBeVisible({ timeout: 30_000 });
		await page.goto("about:blank");

		// The first user's page loads slowly: its start-up request is answered while its scripts are on their way.
		let loadScripts = () => {};
		const scripts = new Promise<void>((resolve) => (loadScripts = resolve));
		let answerApi = () => {};
		const api = new Promise<void>((resolve) => (answerApi = resolve));
		const slow = await context.newPage();
		await slow.route("**/*", async (route) => {
			const request = route.request();
			const { pathname } = new URL(request.url());
			if (request.resourceType() === "script") await scripts;
			else if (pathname.startsWith("/api/") && pathname !== "/api/start") await api;
			await route.continue().catch(() => {});
		});
		const started = slow.waitForResponse((response) => new URL(response.url()).pathname === "/api/start");
		await slow.goto("/inbox", { waitUntil: "commit" });
		const answer = await (await started).text();
		expect(answer).toContain(first.username);

		// Another tab switches the browser to the second user, whose setting is on, and goes away.
		await signInOver(page, second.username);
		await expect(row(page, others)).toBeVisible({ timeout: 30_000 });
		await page.evaluate(([key, id]) => localStorage.setItem(key, id), [SETTING_KEY, second.id]);
		await page.goto("about:blank");

		// The slow page's code runs now. Everything it asks the server is held, so whatever it draws or keeps comes
		// from the start-up answer alone.
		let askedForSession = false;
		slow.on("request", (request) => {
			if (new URL(request.url()).pathname === "/api/auth/me") askedForSession = true;
		});
		const showsFirst = async () => (await slow.locator("body").innerText()).includes(first.username);
		loadScripts();
		await expect.poll(async () => askedForSession || (await showsFirst()), { timeout: 60_000 }).toBe(true);
		// Longer than the copy waits before it writes.
		await slow.waitForTimeout(2_000);
		expect(JSON.stringify((await copyRows(slow)) ?? [])).not.toContain(first.username);
		expect(await showsFirst()).toBe(false);
		expect(askedForSession).toBe(true);

		// Once the server answers, the page is the second user's, and so is all that is kept.
		answerApi();
		await expect(row(slow, others)).toBeVisible({ timeout: 30_000 });
		expect(await showsFirst()).toBe(false);
		await copyHolds(slow, others);
		const rows = (await copyRows(slow))!;
		expect(rows.every((item) => item.user === second.id)).toBe(true);
		expect(JSON.stringify(rows)).not.toContain(first.username);
		await slow.close();
	});

	test("a running page keeps nothing of another user when the tab that switched the account closed halfway", async ({
		page,
		context,
	}) => {
		await signInFirst(page);
		await turnOn(page);
		// The All mailboxes view (it needs a second mailbox) names no mailbox, so whoever the cookie belongs to gets an
		// answer.
		const shared = await createSharedMailbox(admin, `shared-${token}`);
		await shareMailbox(admin, shared, first.id, "read_only");
		await page.evaluate(() => localStorage.setItem("kite-all-mailboxes", "true"));
		await page.goto("/inbox");
		await expect(row(page, kept)).toBeVisible({ timeout: 30_000 });
		await copyHolds(page, kept);

		// The other tab got its new cookie and closed before it changed the session key.
		const mine = await context.cookies();
		const theirs = (await second.api!.storageState()).cookies;
		await context.addCookies(theirs);
		// Mail changes, so the page asks for its list and counts again: the server refuses it the second user's, and the
		// tab loads itself again as the second user, whose choice the setting is not.
		await page.evaluate(() => window.dispatchEvent(new CustomEvent("kite:messages-changed")));
		await expect(row(page, others)).toBeVisible({ timeout: 30_000 });
		await expect(row(page, kept)).toHaveCount(0);
		expect(await stored(page, "kite-session-user")).toBe(second.id);
		// Longer than the copy waits before it writes.
		await page.waitForTimeout(1500);
		expect(JSON.stringify((await copyRows(page)) ?? [])).not.toContain(others);
		expect((await copyRows(page)) ?? []).toEqual([]);

		// Back as the first user, the next start shows nothing of the second, before and after the server answers.
		await page.goto("about:blank");
		await context.addCookies(mine);
		await page.goto("/inbox");
		await expect(row(page, kept)).toBeVisible({ timeout: 30_000 });
		await expect(row(page, others)).toHaveCount(0);
		await copyHolds(page, kept);
		expect(JSON.stringify(await copyRows(page))).not.toContain(others);
		expect((await admin.delete(`/api/mailboxes/${shared}`)).ok()).toBe(true);
	});

	test("another account signing in removes the copy, sees none of it and keeps nothing itself", async ({ page }) => {
		await signInFirst(page);
		await turnOn(page);
		await page.goto("/inbox");
		await expect(row(page, kept)).toBeVisible({ timeout: 30_000 });
		await copyHolds(page, kept);

		await signInOver(page, second.username);
		await expect(row(page, others)).toBeVisible({ timeout: 30_000 });
		await expect(row(page, kept)).toHaveCount(0);
		await expect.poll(() => copyRows(page)).toBeNull();
		await expect.poll(() => stored(page, KEPT_KEY)).toBeNull();

		// The first user's choice is not the second user's: nothing is read at a reload and nothing is kept.
		await page.reload();
		await expect(row(page, others)).toBeVisible({ timeout: 30_000 });
		await expect(row(page, kept)).toHaveCount(0);
		expect(await readAtStart(page)).toBe(false);
		await page.waitForTimeout(1500);
		expect(await copyRows(page)).toBeNull();
		await page.goto("/settings/inbox");
		await expect(page.getByRole("switch", { name: SWITCH })).not.toBeChecked();
	});
});
