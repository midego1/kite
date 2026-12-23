import { expect, test, type Page } from "@playwright/test";
import { STORAGE_STATE } from "./support/constants";
import { apiContext } from "./support/helpers";

/**
 * The start-up request (src/lib/start/start-request-utils.ts): one `GET /api/start`, sent by an inline script before
 * the app's code has loaded, carries the session, the mailboxes, the first list and its counts, which the page
 * otherwise asks for one after another before its first row.
 */

const START_PLAN_KEY = "kite-start-plan";

type Part = { url: string; status: number; body: unknown };

function startUrl(parts: string[]): string {
	const query = new URLSearchParams();
	for (const part of parts) query.append("u", part);
	return `/api/start?${query}`;
}

/** Every request the page makes to the addresses the start-up request stands in for, and to the request itself. */
function watchStart(page: Page) {
	const seen = { start: [] as URL[], session: 0, mailboxes: 0, lists: [] as URL[], counts: [] as URL[] };
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (url.pathname === "/api/start") seen.start.push(url);
		if (url.pathname === "/api/auth/me") seen.session += 1;
		if (url.pathname === "/api/mailboxes") seen.mailboxes += 1;
		if (url.pathname === "/api/messages") seen.lists.push(url);
		if (url.pathname === "/api/messages/counts") seen.counts.push(url);
	});
	return seen;
}

async function inboxShown(page: Page) {
	await expect(page.locator("[data-message-row]").first()).toBeVisible({ timeout: 30_000 });
	await expect(page.getByRole("button", { name: "Compose new email", exact: true })).toBeVisible();
}

test("the start-up request answers only a signed-in browser, and only for lists and counts", async () => {
	const anonymous = await apiContext();
	const refused = await anonymous.get(startUrl(["/api/messages/counts"]));
	expect(refused.status()).toBe(401);
	await anonymous.dispose();

	const admin = await apiContext(STORAGE_STATE);
	for (const part of [
		"/api/accounts",
		"/api/messages",
		"/api/messages/bulk",
		"/api/messages/msg_x/thread?detail=1",
		"https://example.com/api/messages?status=received",
		// What a page never remembers is not answered either.
		"/api/messages?status=received&q=invoice",
		"/api/messages?status=received&cursor=abc",
		"/api/messages?status=received&offset=25",
		"/api/messages?status=received&semantic=0",
	]) {
		expect((await admin.get(startUrl([part]))).status(), part).toBe(400);
	}
	const many = Array.from({ length: 7 }, (_, index) => `/api/messages/counts?mailboxId=mbx_${index}`);
	expect((await admin.get(startUrl(many))).status()).toBe(400);
	await admin.dispose();
});

test("each part is what its own address answers, a refusal included", async () => {
	const admin = await apiContext(STORAGE_STATE);
	const { mailboxes } = (await (await admin.get("/api/mailboxes")).json()) as {
		mailboxes: { id: string; isPrimary?: boolean }[];
	};
	const chosen = (mailboxes.find((mailbox) => mailbox.isPrimary) ?? mailboxes[0]).id;
	const list = `/api/messages?timeZone=UTC&direction=inbound&status=received&mailboxId=${chosen}&limit=25&group=thread`;
	const counts = `/api/messages/counts?mailboxId=${chosen}`;
	const foreign = "/api/messages?status=received&mailboxId=mbx_not_a_mailbox_of_mine";

	const response = await admin.get(startUrl([list, counts, foreign]));
	expect(response.status()).toBe(200);
	expect(response.headers()["cache-control"]).toContain("no-store");
	const { parts } = (await response.json()) as { parts: Part[] };
	expect(parts.map((part) => [part.url, part.status])).toEqual([
		["/api/auth/me", 200],
		["/api/mailboxes", 200],
		[list, 200],
		[counts, 200],
		[foreign, 404],
	]);
	for (const part of parts) {
		const alone = await admin.get(part.url);
		expect(alone.status(), part.url).toBe(part.status);
		expect(part.body, part.url).toEqual(await alone.json());
	}

	// A browser that remembers no mailbox leaves the choice to the server, which answers under the real address.
	const auto = await admin.get(startUrl([list.replace(chosen, "~start"), counts.replace(chosen, "~start")]));
	const answered = ((await auto.json()) as { parts: Part[] }).parts;
	expect(answered.map((part) => part.url)).toEqual(["/api/auth/me", "/api/mailboxes", list, counts]);
	expect(answered[2].body).toEqual(parts[2].body);
	await admin.dispose();
});

test("a first visit and a reload show the Inbox from one start-up request", async ({ page }) => {
	const errors: string[] = [];
	page.on("console", (message) => {
		if (message.type() === "error") errors.push(message.text());
	});
	const seen = watchStart(page);
	await page.goto("/inbox");
	await inboxShown(page);

	expect(seen.start).toHaveLength(1);
	// Nothing remembered yet: the Inbox's own first page, of the mailbox the server chooses.
	const asked = seen.start[0].searchParams.getAll("u");
	expect(asked).toHaveLength(2);
	expect(asked[0]).toContain("status=received");
	expect(asked[0]).toContain("mailboxId=%7Estart");
	expect(seen.session).toBe(0);
	expect(seen.mailboxes).toBe(0);
	expect(seen.lists).toHaveLength(0);

	// The page remembers what it asked for, as addresses only.
	await expect
		.poll(() => page.evaluate((key) => localStorage.getItem(key), START_PLAN_KEY), { timeout: 15_000 })
		.not.toBeNull();
	const plan = JSON.parse((await page.evaluate((key) => localStorage.getItem(key), START_PLAN_KEY)) ?? "{}") as Record<
		string,
		string[]
	>;
	expect(Object.keys(plan)).toEqual(["/inbox"]);
	expect(plan["/inbox"][0]).toMatch(/^\/api\/messages\?.*mailboxId=mbx_/);
	for (const url of plan["/inbox"]) expect(url).toMatch(/^\/api\/messages(\/counts)?(\?|$)/);

	const firstSubject = await page.locator("[data-message-row]").first().innerText();
	const before = { session: seen.session, mailboxes: seen.mailboxes, lists: seen.lists.length };
	seen.start.length = 0;
	seen.counts.length = 0;
	await page.reload();
	await inboxShown(page);
	expect(seen.start).toHaveLength(1);
	// The reload asks for exactly the remembered addresses, so the counts come along as well.
	expect(seen.start[0].searchParams.getAll("u")).toEqual(plan["/inbox"]);
	expect(seen.session).toBe(before.session);
	expect(seen.mailboxes).toBe(before.mailboxes);
	expect(seen.lists).toHaveLength(before.lists);
	expect(seen.counts.map((url) => url.pathname + url.search).filter((url) => plan["/inbox"].includes(url))).toEqual([]);
	expect(await page.locator("[data-message-row]").first().innerText()).toBe(firstSubject);
	expect(errors).toEqual([]);
});

test("a change after the start is read from the server, not from the start-up answer", async ({ page }) => {
	const seen = watchStart(page);
	await page.goto("/inbox");
	await inboxShown(page);
	expect(seen.lists).toHaveLength(0);
	// What the realtime hub does for new mail: the list is asked for again, from its own address.
	const refreshed = page.waitForResponse(
		(response) => new URL(response.url()).pathname === "/api/messages" && response.ok(),
	);
	await page.evaluate(() => window.dispatchEvent(new Event("kite:messages-changed")));
	await refreshed;
	expect(seen.start).toHaveLength(1);
	await inboxShown(page);
});

/**
 * Plays the realtime hub: the socket opens, and `opened` resolves, before the start-up request is answered; every
 * list the page asks for by itself is held until `letListsGo`.
 */
async function openSocketBeforeTheAnswer(page: Page, onOpen: (send: (message: object) => void) => void) {
	// The socket opens this early only in a browser that knows who is signed in, as every one but a first visit does.
	const admin = await apiContext(STORAGE_STATE);
	const { user } = (await (await admin.get("/api/auth/me")).json()) as { user: { id: string } };
	await admin.dispose();
	await page.addInitScript((id) => localStorage.setItem("kite-session-user", id), user.id);
	let open = () => {};
	const opened = new Promise<void>((resolve) => (open = resolve));
	await page.routeWebSocket("**/api/realtime", (socket) => {
		// The page's first message goes out right after its own handling of the open socket.
		socket.onMessage(() => {
			onOpen((message) => socket.send(JSON.stringify(message)));
			open();
		});
	});
	const answered = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/start");
	await page.route("**/api/start?*", async (route) => {
		const response = await route.fetch();
		await opened;
		// The page has handled what the socket said by now.
		await page.waitForTimeout(500);
		await route.fulfill({ response });
	});
	let letListsGo = () => {};
	const gate = new Promise<void>((resolve) => (letListsGo = resolve));
	await page.route(
		(url) => url.pathname === "/api/messages",
		async (route) => {
			await gate;
			await route.continue().catch(() => {});
		},
	);
	return { answered, letListsGo: () => letListsGo() };
}

test("the realtime socket opening does not discard the start-up answer, and still refreshes after it", async ({
	page,
}) => {
	const { answered, letListsGo } = await openSocketBeforeTheAnswer(page, () => {});
	const seen = watchStart(page);
	await page.goto("/inbox");
	expect((await answered).ok()).toBe(true);
	// No list the page asked for itself was answered: the rows are the start-up answer's.
	await inboxShown(page);
	expect(seen.session).toBe(0);
	expect(seen.mailboxes).toBe(0);
	// Mail may have arrived before the socket opened, so the list is asked for once more.
	await expect.poll(() => seen.lists.length, { timeout: 15_000 }).toBe(1);
	letListsGo();
	await inboxShown(page);
});

test("a change the realtime socket announces during the start does discard the start-up answer", async ({ page }) => {
	const { answered, letListsGo } = await openSocketBeforeTheAnswer(page, (send) =>
		send({ type: "revision", revision: "rev_e2e", changed: true }),
	);
	const seen = watchStart(page);
	await page.goto("/inbox");
	expect((await answered).ok()).toBe(true);
	await expect.poll(() => seen.lists.length, { timeout: 30_000 }).toBeGreaterThan(0);
	await expect(page.locator("[data-message-row]")).toHaveCount(0);
	expect(seen.session).toBeGreaterThan(0);
	letListsGo();
	await inboxShown(page);
});

test("without an answer from the start-up request the page asks for everything itself", async ({ page }) => {
	await page.route("**/api/start?*", (route) => route.fulfill({ status: 503, json: { error: "Unavailable" } }));
	const seen = watchStart(page);
	await page.goto("/inbox");
	await inboxShown(page);
	expect(seen.start).toHaveLength(1);
	expect(seen.session).toBeGreaterThan(0);
	expect(seen.mailboxes).toBeGreaterThan(0);
	expect(seen.lists.length).toBeGreaterThan(0);
});

test("a start-up request that never answers does not hold the start", async ({ page }) => {
	await page.route("**/api/start?*", () => undefined);
	const seen = watchStart(page);
	await page.goto("/inbox");
	// The session check gives up on it after its own timeout and asks the server itself; the rest follows.
	await inboxShown(page);
	expect(seen.session).toBeGreaterThan(0);
	expect(seen.lists.length).toBeGreaterThan(0);
});

test("the page is not rendered over and over while one of its files is still on its way", async ({ page }) => {
	// The parts of the app along the start note themselves in the boot trace each time they render, so the writes
	// to it count the renders.
	await page.addInitScript(() => {
		const counted = window as unknown as { traceWrites: number };
		counted.traceWrites = 0;
		const setItem = Storage.prototype.setItem;
		Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
			if (this === window.sessionStorage) counted.traceWrites += 1;
			return setItem.call(this, key, value);
		};
	});
	// The session answer is there at once (the start-up request); a file of the Inbox page arrives two seconds
	// later, so meanwhile React cannot show the page.
	let held = 0;
	await page.route(
		(url) => url.pathname.endsWith("/src/components/messages/message-folder-page.tsx"),
		async (route) => {
			held += 1;
			await new Promise((resolve) => setTimeout(resolve, 2_000));
			await route.continue();
		},
	);
	const seen = watchStart(page);
	await page.goto("/inbox");
	await inboxShown(page);
	expect(seen.start).toHaveLength(1);
	expect(seen.session).toBe(0);
	// The file really was held back: were it renamed, this test would pass without testing anything.
	expect(held).toBeGreaterThan(0);
	// A start writes a few dozen times. Rendering in a loop while waiting wrote thousands of times in those seconds.
	expect(await page.evaluate(() => (window as unknown as { traceWrites: number }).traceWrites)).toBeLessThan(400);
});

test("a page without a list sends no start-up request", async ({ page }) => {
	const seen = watchStart(page);
	await page.goto("/settings/about");
	await expect(page.getByRole("heading", { name: "Help & about" }).first()).toBeVisible({ timeout: 30_000 });
	expect(seen.start).toHaveLength(0);
	expect(seen.session).toBeGreaterThan(0);
});

test.describe("signed out", () => {
	test.use({ storageState: { cookies: [], origins: [] } });

	test("the Inbox still leads to sign-in", async ({ page }) => {
		const seen = watchStart(page);
		await page.goto("/inbox");
		await expect(page).toHaveURL(/\/login/, { timeout: 30_000 });
		expect(seen.start).toHaveLength(1);
		expect(seen.lists).toHaveLength(0);
	});
});
