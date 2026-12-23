import { expect, test, type APIRequestContext, type Page, type Route } from "@playwright/test";
import { useFakeProvider } from "./support/agent";
import {
	AUTO_READ_ACCOUNT_PASSWORD,
	beginAutoReadSnapshot,
	okJson,
	restoreAutoReadSnapshot,
} from "./support/auto-read";
import { BASE_URL, STORAGE_STATE } from "./support/constants";
import { createFolder } from "./support/drive";
import { startFakeModel } from "./support/fake-model";
import type { FakeModel } from "./support/fake-model-types";
import { deliverPhishing, suggestAccount, type ForYouAccount } from "./support/for-you";
import {
	apiContext,
	deliverInbound,
	openMessage,
	retireAccount,
	setSendingSettings,
	uniqueToken,
	waitForMessage,
} from "./support/helpers";

/**
 * Choosing another account in this tab's own account menu (the other tabs are 127 and 128): the page starts over as
 * the new account. Nothing of the old one stays on screen, comes in late or is acted on as the new one, and the new
 * account's data loads by itself, whatever is slow or fails once.
 */

test.use({ storageState: { cookies: [], origins: [] } });

type Person = {
	account: ForYouAccount;
	subject: string;
	other: string;
	event: string;
	folder: string;
	suggestion: string;
};

const token = uniqueToken("same").toLowerCase();
let admin: APIRequestContext;
let fake: FakeModel;
let restoreProvider: (() => Promise<void>) | undefined;
let from: Person;
let into: Person;

/** An account with something of its own on every page the switch is tried from. */
async function person(name: string): Promise<Person> {
	const account = await suggestAccount(admin, name.toLowerCase());
	const { api, mailboxId, address } = account;
	await okJson(await api.patch("/api/settings/layout", { data: { layout: { mailboxTourDismissed: true } } }));
	const own = { subject: `${name} mail ${token}`, other: `${name} spare ${token}` };
	for (const subject of [own.other, own.subject])
		await deliverInbound(api, { from: "sender@elsewhere.example", to: address, subject, text: `Words of ${name}.` });
	const startsAt = new Date();
	startsAt.setHours(startsAt.getHours() + 1, 0, 0, 0);
	const event = `${name} meeting ${token}`;
	await okJson(
		await api.post("/api/calendar/events", {
			data: { title: event, startsAt, endsAt: new Date(startsAt.getTime() + 1_800_000), timeZone: "UTC" },
		}),
	);
	const folder = `${name} files ${token}`;
	await createFolder(api, folder);
	const { subject } = await deliverPhishing(account, mailboxId, address);
	return { account, ...own, event, folder, suggestion: subject! };
}

test.beforeAll(async () => {
	test.setTimeout(300_000);
	admin = await apiContext(STORAGE_STATE);
	fake = await startFakeModel();
	await beginAutoReadSnapshot(admin);
	restoreProvider = await useFakeProvider(admin, fake);
	from = await person("Leaving");
	into = await person("Coming");
});

test.afterAll(async () => {
	await restoreProvider?.();
	await restoreAutoReadSnapshot();
	for (const each of [from, into]) {
		if (!each) continue;
		await retireAccount(admin, each.account.id, each.account.address.split("@")[0]!);
		await each.account.api.dispose();
	}
	await admin?.dispose();
	await fake?.close();
});

const row = (page: Page, subject: string) => page.locator("[data-message-row]").filter({ hasText: subject });
const accountMenu = (page: Page) => page.getByRole("button", { name: "Open account menu" });
const isApi = (url: string) => new URL(url).pathname.startsWith("/api/");
/** The account a request was sent as, by its own word. */
const sentAs = (route: Route) => route.request().headers()["x-kite-expected-user"];

/** Both accounts signed in in this browser; the page shows `from`'s. */
async function openBoth(page: Page, path = "/inbox") {
	for (const each of [into, from])
		await okJson(
			await page.request.post("/api/auth/login", {
				headers: { Origin: BASE_URL },
				data: { email: each.account.address, password: AUTO_READ_ACCOUNT_PASSWORD },
			}),
		);
	await page.goto(path);
}

async function chooseOther(page: Page, address = into.account.address) {
	await accountMenu(page).click();
	await page.getByRole("button").filter({ hasText: address }).last().click();
}

/** The Inbox is `into`'s, whole: rows, account button and unread count; nothing of `from`'s is anywhere in the page. */
async function showsOnlyNewAccount(page: Page) {
	await expect(row(page, into.subject)).toBeVisible({ timeout: 30_000 });
	await expect(accountMenu(page)).toContainText(into.account.address.split("@")[0]!);
	await expect(page.getByRole("link", { name: /^Inbox/ }).first()).toContainText("3");
	await expect(page).toHaveURL(/\/inbox$/);
	await nothingOfOldAccount(page);
}

async function nothingOfOldAccount(page: Page) {
	const html = (await page.locator("body").innerHTML()).toLowerCase();
	const { account, ...own } = from;
	const known = [...Object.values(own), account.address.split("@")[0]!, account.id, account.mailboxId];
	expect(known.filter((text) => html.includes(text.toLowerCase()))).toEqual([]);
}

/** Puts the message a test archived back for the next one, as its own account. */
async function unarchiveOther() {
	const { messages } = await okJson<{ messages: { id: string; subject: string }[] }>(
		await from.account.api.get("/api/messages?status=archived"),
	);
	const ids = messages.filter(({ subject }) => subject === from.other).map(({ id }) => id);
	expect(ids).toHaveLength(1);
	await okJson(await from.account.api.post("/api/messages/bulk", { data: { action: "inbox", messageIds: ids } }));
}

test("the new account's mail loads even when nothing else in the page is drawn again", async ({ page }) => {
	await openBoth(page);
	await expect(row(page, from.subject)).toBeVisible({ timeout: 30_000 });
	// Before the fix the page was only drawn anew when something redrew it while the session was asked for. So here the
	// session is answered at once, and whatever else redraws it comes long after: the page's own payload, the
	// assistant's answer, and the unread badge, which counts again 150 ms after the switch.
	const me = await okJson(await into.account.api.get("/api/auth/me"));
	let answered = () => {};
	const session = new Promise<void>((resolve) => (answered = resolve));
	await page.route("**/api/auth/me", async (route) => {
		await route.fulfill({ json: me });
		setTimeout(answered, 2_000);
	});
	await page.route(
		(url) => url.searchParams.has("_rsc") || url.pathname === "/api/agent/availability",
		async (route) => {
			await session;
			await route.continue().catch(() => {});
		},
	);
	await page.evaluate(() => {
		const later = window.setTimeout.bind(window);
		window.setTimeout = ((run: TimerHandler, ms?: number, ...rest: unknown[]) =>
			later(run, ms === 150 ? 3_000 : ms, ...rest)) as typeof window.setTimeout;
	});
	const sent: { url: string; user: string | undefined }[] = [];
	page.on("request", (request) => {
		if (isApi(request.url())) sent.push({ url: request.url(), user: request.headers()["x-kite-expected-user"] });
	});
	await chooseOther(page);
	await showsOnlyNewAccount(page);
	const switched = sent.findIndex(({ url }) => url.endsWith("/api/auth/switch"));
	const after = sent.slice(switched + 1);
	expect(after.some(({ url }) => url.includes("/api/mailboxes"))).toBe(true);
	expect(after.filter(({ user }) => user === from.account.id)).toEqual([]);
});

test("each part of the new account that fails once, or is slow, still arrives by itself", async ({ page }) => {
	await openBoth(page);
	await expect(row(page, from.subject)).toBeVisible({ timeout: 30_000 });
	const failed = new Set<string>();
	await page.route(
		(url) => ["/api/auth/me", "/api/mailboxes", "/api/messages", "/api/messages/counts"].includes(url.pathname),
		async (route) => {
			const { pathname } = new URL(route.request().url());
			if (!failed.has(pathname)) {
				failed.add(pathname);
				return route.fulfill({ status: 503, json: { error: "Not now" } });
			}
			await new Promise((resolve) => setTimeout(resolve, 1_500));
			await route.continue().catch(() => {});
		},
	);
	await chooseOther(page);
	await expect(row(page, from.subject)).toHaveCount(0);
	await showsOnlyNewAccount(page);
	expect([...failed].sort()).toEqual(["/api/auth/me", "/api/mailboxes", "/api/messages", "/api/messages/counts"]);
});

test("answers of the old account that arrive after the switch, and its notices, are not shown", async ({ page }) => {
	await openBoth(page);
	await expect(row(page, from.subject)).toBeVisible({ timeout: 30_000 });

	// A notice with Undo on screen, and a second action whose answer is still out.
	const act = async (action: string) => {
		await row(page, from.other).hover();
		await row(page, from.other).getByRole("button", { name: action }).first().click();
	};
	await act("Archive");
	await expect(page.locator(".kite-toast").first()).toBeVisible();
	let release = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	let asked = 0;
	let late = 0;
	await page.route("**/api/messages**", async (route) => {
		if (sentAs(route) !== from.account.id) return route.continue();
		asked += 1;
		const response = await route.fetch();
		await held;
		await route.fulfill({ response }).catch(() => {});
		late += 1;
	});
	await page
		.getByRole("link", { name: /^Starred/ })
		.first()
		.click();
	await page
		.getByRole("link", { name: /^Drafts/ })
		.first()
		.click();
	await expect.poll(() => asked).toBeGreaterThan(0);

	await chooseOther(page);
	await showsOnlyNewAccount(page);
	await expect(page.locator(".kite-toast")).toHaveCount(0);
	release();
	await expect.poll(() => late).toBe(asked);
	// The page has had the answers, and two frames to draw what it would make of them.
	await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
	await showsOnlyNewAccount(page);
	await expect(page.locator(".kite-toast")).toHaveCount(0);

	await unarchiveOther();
});

test("an open message is closed, and going back does not open it again", async ({ page }) => {
	await openBoth(page);
	await openMessage(page, from.subject);
	await expect(page.locator("body")).toContainText(from.subject);
	const opened = new URL(page.url()).pathname;
	await chooseOther(page);
	await showsOnlyNewAccount(page);

	// By its address, or with the browser's Back button, the server gives the new account nothing of it.
	const direct = await page.request.get(`/api/messages/${opened.split("/").pop()}`);
	expect(direct.status()).toBe(404);
	await page.goBack();
	await showsOnlyNewAccount(page);
});

test("the last words of a message being written are saved for the old account, never as the new one", async ({
	page,
}) => {
	await openBoth(page);
	await expect(row(page, from.subject)).toBeVisible({ timeout: 30_000 });
	const writes: { method: string; user: string | undefined }[] = [];
	page.on("request", (request) => {
		if (/\/api\/drafts/.test(request.url()) && request.method() !== "GET")
			writes.push({ method: request.method(), user: request.headers()["x-kite-expected-user"] });
	});
	await page.getByRole("button", { name: "Compose new email", exact: true }).click();
	const subject = `Unsent ${uniqueToken("words")}`;
	await accountMenu(page).click();
	await page.locator("[data-compose-sheet]").getByPlaceholder("Subject").fill(subject);
	// Within the 900 ms the save waits for more words.
	const other = page.getByRole("button").filter({ hasText: into.account.address }).last();
	if (!(await other.isVisible())) await accountMenu(page).click();
	await other.click();
	await showsOnlyNewAccount(page);
	await expect(page.locator("[data-compose-sheet]")).toHaveCount(0);

	const drafts = async (each: Person) =>
		JSON.stringify(await okJson(await each.account.api.get("/api/messages?status=draft&direction=outbound")));
	await expect.poll(() => drafts(from)).toContain(subject);
	// Longer than the 900 ms after which the composer would have saved by itself.
	await page.waitForTimeout(1_500);
	expect(await drafts(into)).not.toContain(subject);
	expect(writes.length).toBeGreaterThan(0);
	expect(writes.filter(({ user }) => user !== from.account.id)).toEqual([]);
});

test("a message that cannot be saved keeps the account until it is closed", async ({ page }) => {
	await openBoth(page);
	await expect(row(page, from.subject)).toBeVisible({ timeout: 30_000 });
	await page.route("**/api/drafts**", (route) =>
		route.request().method() === "GET" ? route.continue() : route.fulfill({ status: 503, json: { error: "Not now" } }),
	);
	await page.getByRole("button", { name: "Compose new email", exact: true }).click();
	const subject = page.locator("[data-compose-sheet]").getByPlaceholder("Subject");
	await subject.fill("Words that must stay");
	await chooseOther(page);
	await expect(page.getByText("Your message could not be saved, so the account was not changed.")).toBeVisible();
	await expect(row(page, from.subject)).toBeVisible();
	await expect(subject).toHaveValue("Words that must stay");
	// The page takes input again, and the switch works once the message can be saved.
	await subject.fill("Words that were kept");
	await page.unroute("**/api/drafts**");
	await chooseOther(page);
	await showsOnlyNewAccount(page);
	await expect
		.poll(async () =>
			JSON.stringify(await okJson(await from.account.api.get("/api/messages?status=draft&direction=outbound"))),
		)
		.toContain("Words that were kept");
});

/** By its words: a bar left behind may be under something, or without a role. */
const undoBar = (page: Page) => page.locator('[role="status"]').filter({ hasText: /Sending in \d+s/ });

/** Writes and sends a message as `from`, up to its undo bar. */
async function sendAsOld(page: Page, subject: string) {
	await page.getByRole("button", { name: "Compose new email", exact: true }).click();
	const composer = page.locator("[data-compose-sheet]");
	await composer.getByPlaceholder("Subject").fill(subject);
	const to = composer.getByLabel("To", { exact: true });
	await to.fill("receiver@e2e.test");
	await to.press("Enter");
	await composer.getByRole("textbox", { name: "Message body" }).fill("Held for a moment.");
	await composer.getByRole("button", { name: "Send", exact: true }).click();
	await expect(undoBar(page)).toContainText(subject);
}

test("a held message goes out for the old account, and the new one sees nothing of it", async ({ page }) => {
	await setSendingSettings(from.account.api, { previewEnabled: false, undoSeconds: 10 });
	const subject = `Goes out ${uniqueToken("held")}`;
	await openBoth(page);
	await expect(row(page, from.subject)).toBeVisible({ timeout: 30_000 });
	await sendAsOld(page, subject);
	await chooseOther(page);
	// Shorter than its undo window, which would hide a bar left behind.
	await expect(undoBar(page)).toHaveCount(0, { timeout: 3_000 });
	await showsOnlyNewAccount(page);
	await waitForMessage(from.account.api, subject, { status: "sent" });
	await expect(page.getByText("Message sent")).toHaveCount(0);
	expect(await page.locator("body").innerHTML()).not.toContain(subject);
});

test("an Undo under way at the switch shows the new account nothing, and works again on the way back", async ({
	page,
}) => {
	await setSendingSettings(from.account.api, { previewEnabled: false, undoSeconds: 30 });
	const subject = `Taken back ${uniqueToken("undo")}`;
	await openBoth(page);
	await expect(row(page, from.subject)).toBeVisible({ timeout: 30_000 });
	await sendAsOld(page, subject);
	let release = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	let undone = false;
	let late = false;
	await page.route("**/api/send/undo", async (route) => {
		const response = await route.fetch();
		expect(response.ok()).toBe(true);
		undone = true;
		await held;
		await route.fulfill({ response }).catch(() => {});
		late = true;
	});
	await undoBar(page).getByRole("button", { name: "Undo" }).click();
	await expect.poll(() => undone).toBe(true);
	await chooseOther(page);
	await showsOnlyNewAccount(page);
	release();
	await expect.poll(() => late).toBe(true);
	await page.waitForTimeout(1_000);
	await expect(page.locator("[data-compose-sheet]")).toHaveCount(0);
	await expect(page.locator(".kite-toast")).toHaveCount(0);
	await expect(undoBar(page)).toHaveCount(0);
	expect(await page.locator("body").innerHTML()).not.toContain(subject);
	await page.unroute("**/api/send/undo");

	// The first account finds its message as a draft; sent again it is the same message, and its Undo is a new one.
	await chooseOther(page, from.account.address);
	await expect(row(page, from.subject)).toBeVisible({ timeout: 30_000 });
	await page
		.getByRole("link", { name: /^Drafts/ })
		.first()
		.click();
	await row(page, subject).click();
	const composer = page.locator("[data-compose-sheet]");
	await expect(composer.getByPlaceholder("Subject")).toHaveValue(subject);
	await composer.getByRole("button", { name: "Send", exact: true }).click();
	await expect(undoBar(page)).toContainText(subject);
	await undoBar(page).getByRole("button", { name: "Undo" }).click();
	await expect(page.getByText("Sending undone")).toBeVisible();
	await expect(composer.getByPlaceholder("Subject")).toHaveValue(subject);
	await expect(undoBar(page)).toHaveCount(0);
});

for (const { name, path, of } of [
	{ name: "search results", path: "/inbox", of: (each: Person) => each.subject },
	{ name: "For you", path: "/for-you", of: (each: Person) => each.suggestion },
	{ name: "Calendar", path: "/calendar", of: (each: Person) => each.event },
	{ name: "Drive", path: "/drive", of: (each: Person) => each.folder },
]) {
	test(`${name}: the switch leaves none of the old account's, and the page opens as the new account's`, async ({
		page,
	}) => {
		await openBoth(page, path);
		if (path === "/inbox") {
			const field = page.locator("[data-search-field]").first();
			await field.fill(token);
			await field.press("Enter");
		}
		await expect(page.getByText(of(from)).first()).toBeVisible({ timeout: 30_000 });
		await chooseOther(page);
		await showsOnlyNewAccount(page);
		await expect(page.locator("[data-search-field]").first()).toHaveValue("");
		if (path === "/inbox") return;

		// Back to the page it was, inside the same document: what the page kept in memory would show here.
		await page.evaluate((to) => history.pushState(null, "", to), path);
		await page.goBack();
		await page.evaluate((to) => {
			const link = [...document.querySelectorAll<HTMLAnchorElement>("a[href]")].find((a) => a.pathname === to);
			link?.click();
		}, path);
		await expect(page).toHaveURL(new RegExp(`${path}$`));
		await expect(page.getByText(of(into)).first()).toBeVisible({ timeout: 30_000 });
		await nothingOfOldAccount(page);
	});
}

test("every action on a message says for which account it is meant, and the server refuses the wrong one", async ({
	page,
}) => {
	await openBoth(page);
	const writes: { path: string; user: string | undefined }[] = [];
	page.on("request", (request) => {
		if (isApi(request.url()) && request.method() !== "GET")
			writes.push({ path: new URL(request.url()).pathname, user: request.headers()["x-kite-expected-user"] });
	});
	await openMessage(page, from.subject);
	for (const action of ["Star", /^Mark as (un)?read$/, "Archive"]) {
		const before = writes.length;
		await row(page, from.other).hover();
		await row(page, from.other).getByRole("button", { name: action, exact: true }).click();
		await expect.poll(() => writes.length, { message: String(action) }).toBeGreaterThan(before);
	}
	await expect(row(page, from.other)).toHaveCount(0);
	await unarchiveOther();
	expect(writes.filter(({ user }) => user !== from.account.id)).toEqual([]);

	// The cookie is the other account's while the page still shows this one: each action is refused, none is done.
	const { messages } = await okJson<{ messages: { id: string; subject: string }[] }>(
		await from.account.api.get("/api/messages?status=received"),
	);
	const id = messages.find(({ subject }) => subject === from.other)!.id;
	const mailboxId = from.account.mailboxId;
	for (const [method, path, data] of [
		["POST", "/api/messages/bulk", { action: "archive", messageIds: [id] }],
		["POST", "/api/messages/bulk", { action: "trash", messageIds: [id] }],
		["POST", "/api/messages/bulk", { action: "read", messageIds: [id] }],
		["POST", "/api/drafts", { mailboxId, subject: "A reply", inReplyTo: id }],
		["POST", "/api/send", { mailboxId, to: "someone@e2e.test", subject: "A reply", text: "Hello" }],
	] as const) {
		const response = await into.account.api.fetch(path, {
			method,
			data,
			headers: { "X-Kite-Expected-User": from.account.id },
		});
		expect(response.status(), `${path} ${JSON.stringify(data)}`).toBe(401);
	}
});

/** The users whose conversations mail kept in this browser holds, or null while there is no such database. */
function keptFor(page: Page): Promise<string[] | null> {
	return page.evaluate(async () => {
		const databases = await indexedDB.databases();
		if (!databases.some(({ name }) => name === "kite-local-mail")) return null;
		return new Promise<string[]>((resolve, reject) => {
			const open = indexedDB.open("kite-local-mail");
			open.onerror = () => reject(open.error);
			open.onsuccess = () => {
				const all = open.result.transaction("conversations").objectStore("conversations").getAllKeys();
				all.onsuccess = () => {
					open.result.close();
					resolve(all.result.map((key) => String(key).split("\n")[0]!));
				};
			};
		});
	});
}

/** `from` with mail kept in this browser and one conversation in it; the address of that conversation. */
async function keepOne(page: Page) {
	await openBoth(page);
	await expect(row(page, from.subject)).toBeVisible({ timeout: 30_000 });
	// Signing in on the page leaves this key, which the copy belongs to; `openBoth` signs in without a page.
	await page.evaluate((id) => localStorage.setItem("kite-session-user", id), from.account.id);
	await page.goto("/settings/inbox");
	const setting = page.getByRole("switch", { name: "Keep mail in this browser" });
	await setting.click();
	await expect(setting).toBeChecked();
	await page.goto("/inbox");
	await openMessage(page, from.subject);
	await expect(wordsOfOld(page)).toBeVisible({ timeout: 30_000 });
	await expect.poll(() => keptFor(page), { timeout: 20_000 }).toEqual([from.account.id]);
	return new URL(page.url()).pathname;
}

const wordsOfOld = (page: Page) => page.locator("[data-reader-scroll]").getByText("Words of Leaving.");

test("conversations kept in this browser go with the account, also when its answer comes after the switch", async ({
	page,
}) => {
	const opened = await keepOne(page);
	const words = wordsOfOld(page);

	// Opened again it comes from the copy, while the server's answer (and those fetched ahead) waits.
	let release = () => {};
	let held = new Promise<void>((resolve) => (release = resolve));
	const asked: (string | undefined)[] = [];
	let late = 0;
	await page.route(
		(url) => /^\/api\/messages\/[^/]+\/thread$/.test(url.pathname),
		async (route) => {
			asked.push(sentAs(route));
			const response = await route.fetch();
			await held;
			await route.fulfill({ response }).catch(() => {});
			late += 1;
		},
	);
	await page.goto(opened);
	await expect(words).toBeVisible({ timeout: 30_000 });
	expect(late).toBe(0);
	await chooseOther(page);
	await showsOnlyNewAccount(page);
	await expect.poll(() => keptFor(page)).toBeNull();
	release();
	await expect.poll(() => late).toBe(asked.length);
	// Longer than the copy waits before it writes (three seconds at most).
	await page.waitForTimeout(3_500);
	expect(await keptFor(page)).toBeNull();
	await showsOnlyNewAccount(page);
	expect(new Set(asked)).toEqual(new Set([from.account.id]));

	// By its address the new account is shown nothing of it, before the server answers nor after.
	held = new Promise<void>((resolve) => (release = resolve));
	asked.length = 0;
	await page.goto(opened);
	await expect.poll(() => asked, { timeout: 30_000 }).toContain(into.account.id);
	await page.waitForTimeout(500);
	await nothingOfOldAccount(page);
	release();
	await expect(page.getByText("Not found")).toBeVisible();
	await nothingOfOldAccount(page);
	expect(await keptFor(page)).toBeNull();

	// Back in the first account the copy starts empty: its own mail waits for the server, and is then kept again.
	await page.goto("/inbox");
	await expect(row(page, into.subject)).toBeVisible({ timeout: 30_000 });
	await chooseOther(page, from.account.address);
	await expect(row(page, from.subject)).toBeVisible({ timeout: 30_000 });
	held = new Promise<void>((resolve) => (release = resolve));
	asked.length = 0;
	await openMessage(page, from.subject);
	await expect.poll(() => asked.length).toBeGreaterThan(0);
	await page.waitForTimeout(500);
	await expect(words).toHaveCount(0);
	release();
	await expect(words).toBeVisible({ timeout: 30_000 });
	await expect.poll(() => keptFor(page), { timeout: 20_000 }).toEqual([from.account.id]);

	// Signing out takes it along too, although the other account is still signed in here.
	await accountMenu(page).click();
	await page.getByRole("button", { name: "Sign out" }).click();
	await expect.poll(() => keptFor(page), { timeout: 30_000 }).toBeNull();
	await expect(words).toHaveCount(0);
	await page.waitForTimeout(3_500);
	expect(await keptFor(page)).toBeNull();
	await nothingOfOldAccount(page);
});

test("a kept conversation gives way when the server says that another account is signed in", async ({ page }) => {
	const opened = await keepOne(page);
	// Another tab changed the cookie and closed before it could say so here.
	await page.goto("about:blank");
	await okJson(
		await page.request.post("/api/auth/login", {
			headers: { Origin: BASE_URL },
			data: { email: into.account.address, password: AUTO_READ_ACCOUNT_PASSWORD },
		}),
	);
	await page.goto(opened);
	await showsOnlyNewAccount(page);
	await expect.poll(() => keptFor(page)).toBeNull();
	await page.waitForTimeout(3_500);
	expect(await keptFor(page)).toBeNull();
	await showsOnlyNewAccount(page);
});

// Last: it leaves both accounts in the glass design.
test("the mailbox tabs over the list are the new account's, whichever tab was chosen", async ({ page }) => {
	const { domains } = await okJson<{ domains: { id: string; hostname: string }[] }>(await admin.get("/api/domains"));
	const extra = async ({ account }: Person, name: string) => {
		const localPart = `${name.toLowerCase()}-${uniqueToken("tab").toLowerCase()}`;
		await okJson(
			await admin.post("/api/mailboxes", {
				data: { domainId: domains[0]!.id, localPart, displayName: name, ownerUserId: account.id },
			}),
		);
		await okJson(
			await account.api.patch("/api/settings/layout", {
				data: { layout: { inboxDesign: "glass", inboxView: "list" } },
			}),
		);
	};
	await extra(from, "Oldsales");
	await extra(into, "Newsales");
	await openBoth(page, "/inbox?inbox=glass");
	const tabs = page.locator("[data-mailbox-tabs]").getByRole("tab");
	const old = tabs.filter({ hasText: "Oldsales" });
	await old.click({ timeout: 30_000 });
	await expect(old).toHaveAttribute("aria-selected", "true");

	// The old account's mailboxes and counts, asked for again just before the switch, answer long after it.
	let release = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	let asked = 0;
	let late = 0;
	await page.route(
		(url) => url.pathname === "/api/mailboxes" || url.pathname === "/api/messages/counts",
		async (route) => {
			if (sentAs(route) !== from.account.id) return route.continue();
			asked += 1;
			const response = await route.fetch();
			await held;
			await route.fulfill({ response }).catch(() => {});
			late += 1;
		},
	);
	await page.evaluate(() => window.dispatchEvent(new Event("kite:messages-changed")));
	await expect.poll(() => asked).toBeGreaterThan(0);
	await chooseOther(page);

	const showsNewTabs = async () => {
		await expect(tabs.filter({ hasText: "Newsales" })).toBeVisible({ timeout: 30_000 });
		await expect(tabs).toHaveCount(3);
		await expect(page.getByRole("tab", { selected: true })).toHaveCount(1);
		await expect(old).toHaveCount(0);
		await nothingOfOldAccount(page);
		expect(await page.locator("body").innerHTML()).not.toContain("Oldsales");
	};
	await showsNewTabs();
	release();
	await expect.poll(() => late).toBe(asked);
	await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
	await showsNewTabs();
	// Choosing a tab lists that mailbox's mail, as the new account.
	await tabs
		.filter({ hasText: into.account.address.split("@")[0]! })
		.or(tabs.nth(1))
		.first()
		.click();
	await expect(row(page, into.subject)).toBeVisible();
	await nothingOfOldAccount(page);
});
