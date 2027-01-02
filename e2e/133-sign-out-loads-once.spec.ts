import { expect, test, type APIRequestContext, type Page, type Response, type Route } from "@playwright/test";
import { AUTO_READ_ACCOUNT_PASSWORD, createSignedInAccount } from "./support/auto-read";
import { ADMIN, DOMAIN, STORAGE_STATE } from "./support/constants";
import { apiContext, deliverInbound, retireAccount, signIn, uniqueToken, waitForHydration } from "./support/helpers";

/**
 * Signing out takes the tab to the sign-in page once, whatever was still asked for: the page is never loaded a second
 * time by an answer that belongs to the account it left (src/lib/auth/client.ts). Both orders that used to do that are
 * made here by holding answers back.
 */

// Signing out must not end the session the other specs share.
test.use({ storageState: { cookies: [], origins: [] } });

const token = uniqueToken("once").toLowerCase();
/** Somebody else, who signs in where the admin signed out. */
const other = { username: `next-${token}`, subject: `Next user's ${token}`, id: "" };
let admin: APIRequestContext;

test.beforeAll(async () => {
	admin = await apiContext(STORAGE_STATE);
	const { id, api } = await createSignedInAccount(admin, other.username);
	other.id = id;
	const tour = await api.patch("/api/settings/layout", { data: { layout: { mailboxTourDismissed: true } } });
	expect(tour.ok(), await tour.text()).toBe(true);
	const to = `${other.username}@${DOMAIN}`;
	await deliverInbound(api, { from: "sender@elsewhere.example", to, subject: other.subject, text: "Theirs." });
	await api.dispose();
});

test.afterAll(async () => {
	if (other.id) await retireAccount(admin, other.id, other.username);
	await admin.dispose();
});

test.afterEach(async ({ page }) => {
	await page.unrouteAll({ behavior: "ignoreErrors" });
});

type Held = Window & { __sameDocument?: boolean; __held?: string[] };

/** What the cards of the empty reading pane ask for, whose refusal used to load the sign-in page. */
const PANE_REQUESTS = /^\/api\/(external-accounts|admin\/overview|calendar|finance)/;

/** Signs in, waits until the Inbox and the empty reading pane are there, and watches the tab from then on. */
async function openInbox(page: Page) {
	await signIn(page, ADMIN.email, ADMIN.password);
	await expect(page.locator("[data-message-row]").first()).toBeVisible({ timeout: 30_000 });
	await expect(page.locator("[data-command-center]")).toBeVisible();
	await page.waitForLoadState("networkidle");
	await page.evaluate(() => {
		(window as Held).__sameDocument = true;
	});
	const seen = { documents: 0, refused: [] as string[] };
	page.on("request", (request) => {
		if (request.resourceType() === "document" && request.frame() === page.mainFrame()) seen.documents += 1;
	});
	page.on("response", (response: Response) => {
		if (response.status() === 401) seen.refused.push(new URL(response.url()).pathname);
	});
	return seen;
}

const refreshMail = (page: Page) => page.evaluate(() => window.dispatchEvent(new CustomEvent("kite:messages-changed")));

async function pressSignOut(page: Page) {
	await page.getByRole("button", { name: "Open account menu" }).click();
	await page.getByRole("button", { name: "Sign out" }).click();
}

/** The sign-in page is there and stays: what is typed in it is not lost to a second load. */
async function staysOnSignIn(page: Page, seen: { documents: number }) {
	await expect(page).toHaveURL(/\/login$/);
	await waitForHydration(page);
	await page.getByLabel("Email").fill(ADMIN.email);
	// Longer than any answer that is still on its way.
	await page.waitForTimeout(2_000);
	expect(seen.documents, "times the tab loaded a page after signing out").toBe(0);
	expect(await page.evaluate(() => (window as Held).__sameDocument)).toBe(true);
	await expect(page.getByLabel("Email")).toHaveValue(ADMIN.email);
}

async function signInAgain(page: Page, email = ADMIN.email, password = ADMIN.password) {
	await page.getByLabel("Email").fill(email);
	await page.getByLabel("Password").fill(password);
	await page.getByRole("button", { name: "Sign in", exact: true }).click();
	await expect(page.locator("[data-message-row]").first()).toBeVisible({ timeout: 30_000 });
	await expect(page.locator("[data-command-center]")).toBeVisible();
}

/**
 * Holds the counts and the sign-out answer in the page itself. Once released, the counts are drawn, and the sign-out
 * is answered right after React put them on screen and before it ran that drawing's effects: a gap of one task, which
 * the network only hits by luck. The effects then find an emptied query cache and ask for everything again.
 */
async function holdUntilDrawn(page: Page) {
	await page.evaluate(() => {
		const real = window.fetch.bind(window);
		const held: string[] = [];
		(window as Held).__held = held;
		let showCounts = () => {};
		const countsShown = new Promise<void>((resolve) => (showCounts = resolve));
		let answerSignOut = () => {};
		const signOutAnswered = new Promise<void>((resolve) => (answerSignOut = resolve));
		/** An answer that is read without another trip through the network's own tasks. */
		const whole = async (response: globalThis.Response, change = (body: unknown) => body) => {
			const body: unknown = change(await response.json());
			response.json = () => Promise.resolve(body);
			return response;
		};
		window.fetch = async (input, init) => {
			const path = new URL(String(input), location.href).pathname;
			if (path === "/api/messages/counts") {
				// Another number than the one on screen, so that drawing it changes the page.
				const answer = await whole(await real(input, init), (body) => {
					const { counts } = body as { counts: { folders: { inbox: { unread: number } } } };
					counts.folders.inbox.unread += 7;
					return body;
				});
				held.push("counts");
				await countsShown;
				return answer;
			}
			if (path === "/api/auth/logout") {
				const answer = await whole(await real(input, init));
				held.push("sign-out");
				new MutationObserver((_changes, observer) => {
					observer.disconnect();
					answerSignOut();
				}).observe(document.querySelector("[data-command-center]")!, {
					childList: true,
					characterData: true,
					subtree: true,
				});
				showCounts();
				await signOutAnswered;
				window.fetch = real;
				return answer;
			}
			return real(input, init);
		};
	});
}

test("mail drawn just before the sign-out answer asks for nothing without an account", async ({ page }) => {
	const seen = await openInbox(page);
	// As Reload in the "Kite was updated" notice leaves it.
	await page.evaluate(() => sessionStorage.setItem("kite-reload-flight", String(Date.now())));
	await holdUntilDrawn(page);
	await refreshMail(page);
	await expect.poll(() => page.evaluate(() => (window as Held).__held)).toContain("counts");
	await pressSignOut(page);

	await staysOnSignIn(page, seen);
	expect(seen.refused.filter((path) => PANE_REQUESTS.test(path))).toEqual([]);
	expect(await page.evaluate(() => sessionStorage.getItem("kite-reload-flight"))).toBeNull();
	await page.getByLabel("Email").fill("");
	expect(await page.locator("body").innerText()).not.toContain(ADMIN.email);
	await expect(page.locator("[data-message-row], [data-command-center]")).toHaveCount(0);

	// Somebody else signs in in the same document: everything is theirs, and nothing waits for the admin's answers.
	await signInAgain(page, `${other.username}@${DOMAIN}`, AUTO_READ_ACCOUNT_PASSWORD);
	await expect(page.locator("[data-message-row]")).toHaveCount(1);
	await expect(page.locator("[data-message-row]")).toContainText(other.subject);
	await expect(page.getByRole("button", { name: "Open account menu" })).toContainText(other.username);
	expect(await page.locator("body").innerText()).not.toContain(ADMIN.email);
	expect(seen.documents).toBe(0);
});

test("mail refused before the sign-out answer leaves the way to sign-in to the sign-out", async ({ page }) => {
	const seen = await openInbox(page);
	const mail: Route[] = [];
	let signOut: (() => Promise<void>) | undefined;
	await page.route(/\/api\/messages(\/counts)?\?/, (route) => void mail.push(route));
	await page.route("**/api/auth/logout", async (route) => {
		const response = await route.fetch();
		signOut = () => route.fulfill({ response });
	});
	await refreshMail(page);
	await expect.poll(() => mail.length).toBeGreaterThanOrEqual(2);
	await pressSignOut(page);
	await expect.poll(() => !!signOut).toBe(true);

	// The server has ended the session, so it refuses the mail, and the tab has not heard yet that it is signed out.
	await page.unroute(/\/api\/messages(\/counts)?\?/);
	const checked = page.waitForResponse((response) => response.url().endsWith("/api/auth/me"));
	for (const route of mail) await route.continue();
	expect((await checked).status()).toBe(401);
	await page.waitForTimeout(500);
	expect(seen.documents).toBe(0);
	await signOut!();

	await staysOnSignIn(page, seen);
	await signInAgain(page);
	expect(seen.documents).toBe(0);
});

test("a session that ended on the server still brings the tab to sign-in, once", async ({ page }) => {
	const seen = await openInbox(page);
	await page.context().clearCookies();
	await refreshMail(page);
	await expect(page).toHaveURL(/\/login$/);
	await waitForHydration(page);
	await page.getByLabel("Email").fill(ADMIN.email);
	await page.waitForTimeout(2_000);
	expect(seen.documents).toBe(1);
	await expect(page.getByLabel("Email")).toHaveValue(ADMIN.email);
	await signInAgain(page);
});

test("a tab that follows a sign-out in another tab is not loaded again by an answer that comes late", async ({
	page,
	context,
}) => {
	await openInbox(page);
	const following = await context.newPage();
	await following.goto("/inbox");
	await expect(following.locator("[data-message-row]").first()).toBeVisible({ timeout: 30_000 });
	await following.waitForLoadState("networkidle");
	// The tab loads itself again, and that page asks for the counts before it knows that nobody is signed in.
	const late: Route[] = [];
	await following.route(
		(url) => url.pathname === "/api/messages/counts",
		(route) => void late.push(route),
	);
	await pressSignOut(page);

	await expect(page).toHaveURL(/\/login$/);
	await expect(following).toHaveURL(/\/login$/, { timeout: 30_000 });
	await waitForHydration(following);
	await following.getByLabel("Email").fill(ADMIN.email);
	let documents = 0;
	following.on("request", (request) => {
		if (request.resourceType() === "document" && request.frame() === following.mainFrame()) documents += 1;
	});
	const refused = following.waitForResponse((response) => new URL(response.url()).pathname === "/api/messages/counts");
	expect(late.length).toBeGreaterThan(0);
	// Requests of the page before the reload are gone.
	for (const route of late) await route.continue().catch(() => {});
	expect((await refused).status()).toBe(401);
	await following.waitForTimeout(2_000);
	expect(documents).toBe(0);
	await expect(following.getByLabel("Email")).toHaveValue(ADMIN.email);
	await expect(following.locator("[data-message-row], [data-command-center]")).toHaveCount(0);
	await following.unrouteAll({ behavior: "ignoreErrors" });
});
