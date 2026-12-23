import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { DOMAIN, STORAGE_STATE } from "./support/constants";
import { AUTO_READ_ACCOUNT_PASSWORD, createSignedInAccount } from "./support/auto-read";
import { turnScreenerOff } from "./support/screener";
import { apiContext, deliverInbound, retireAccount, signIn, uniqueToken, waitForHydration } from "./support/helpers";

/**
 * Conversations in mail kept in this browser (src/lib/local-copy/conversation-copy-utils.ts): with the setting on, a
 * conversation opened before is drawn before the server answers, and the answer then replaces it with the open message,
 * a selection and a reply left where they are. What the server no longer gives goes, and another account sees nothing.
 */

test.use({ storageState: { cookies: [], origins: [] } });

const token = uniqueToken("conv").toLowerCase();
const first = { username: `first-${token}`, id: "", api: null as APIRequestContext | null };
const second = { username: `second-${token}`, id: "", api: null as APIRequestContext | null };
const FROM = "Sender <sender@elsewhere.example>";
const subject = `Plan ${token}`;
const doomed = `Doomed ${token}`;
let admin: APIRequestContext;
let openedId = "";
let doomedId = "";
let closedId = "";
let readElsewhereId = "";

const thread = (url: URL) => /^\/api\/messages\/[^/]+\/thread$/.test(url.pathname);
const article = (page: Page, id: string) => page.locator(`[data-reader-scroll] article[data-message-id="${id}"]`);
const bodyOf = (page: Page, id: string) => article(page, id).frameLocator("iframe.email-body").locator("body");

/** The messages the kept conversations were opened by, or null without a database. */
function keptIds(page: Page): Promise<string[] | null> {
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
					resolve(all.result.map((key) => String(key).split("\n")[1]));
				};
			};
		});
	});
}

/** Whether a kept message list has a row for this message. */
function inKeptList(page: Page, id: string): Promise<boolean> {
	return page.evaluate(
		(messageId) =>
			new Promise<boolean>((resolve, reject) => {
				const open = indexedDB.open("kite-local-mail");
				open.onerror = () => reject(open.error);
				open.onsuccess = () => {
					const all = open.result.transaction("answers").objectStore("answers").getAll();
					all.onsuccess = () => {
						open.result.close();
						const rows = all.result.flatMap((answer) => answer.body?.messages ?? []);
						resolve(rows.some((row: { id: string }) => row.id === messageId));
					};
				};
			}),
		id,
	);
}

/** Holds the reader's requests until the returned function is called; `asked` counts them. */
async function holdThreads(page: Page) {
	let release = () => {};
	const gate = new Promise<void>((resolve) => (release = resolve));
	const held = { asked: 0, answered: 0, release: () => release() };
	await page.route(thread, async (route) => {
		held.asked += 1;
		await gate;
		held.answered += 1;
		await route.continue().catch(() => {});
	});
	return held;
}

async function start(page: Page) {
	await signIn(page, `${first.username}@${DOMAIN}`, AUTO_READ_ACCOUNT_PASSWORD);
	await expect(page).toHaveURL(/\/inbox/);
	await page.goto("/settings/inbox");
	const toggle = page.getByRole("switch", { name: "Keep mail in this browser" });
	await toggle.click();
	await expect(toggle).toBeChecked();
}

async function openAndKeep(page: Page, id: string, text: string) {
	await page.goto(`/inbox/${id}`);
	await expect(article(page, id)).toContainText(text, { timeout: 30_000 });
	await expect.poll(() => keptIds(page), { timeout: 20_000 }).toContain(id);
}

test.beforeAll(async () => {
	admin = await apiContext(STORAGE_STATE);
	for (const account of [first, second]) {
		const created = await createSignedInAccount(admin, account.username);
		account.id = created.id;
		account.api = created.api;
	}
	const to = `${first.username}@${DOMAIN}`;
	const lines = Array.from({ length: 60 }, (_, i) => `<p>Line ${i} of the plan.</p>`).join("");
	const html = `<div><script>window.top.hacked = true</script><img src="https://images.example/pixel.png">${lines}</div>`;
	openedId = (
		await deliverInbound(first.api!, {
			from: FROM,
			to,
			subject,
			text: "The plan.",
			html,
			messageId: `<${token}@e2e.test>`,
		})
	).id;
	const deliver = async (name: string, text: string) =>
		(await deliverInbound(first.api!, { from: FROM, to, subject: name, text })).id;
	doomedId = await deliver(doomed, "Gone soon.");
	closedId = await deliver(`Closed ${token}`, "Deleted in a hurry.");
	readElsewhereId = await deliver(`Elsewhere ${token}`, "Read on a phone.");
});

test.afterAll(async () => {
	for (const account of [first, second]) {
		if (account.id) await retireAccount(admin, account.id, account.username);
		await account.api?.dispose();
	}
	await admin.dispose();
});

test("a conversation opened before is there before the server answers, and the answer moves nothing", async ({
	page,
}) => {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	const remote: string[] = [];
	page.on("request", (request) => {
		if (/images\.example|\/api\/remote-images/.test(request.url())) remote.push(request.url());
	});
	await start(page);
	await page.goto(`/inbox/${openedId}`);
	await expect(bodyOf(page, openedId)).toContainText("Line 59 of the plan.", { timeout: 30_000 });
	await expect.poll(() => keptIds(page), { timeout: 20_000 }).toEqual([openedId]);
	const fresh = await article(page, openedId).locator("iframe.email-body").getAttribute("srcdoc");

	// While the browser is away, the sender writes again in the same conversation. Newest first, it goes on top.
	await page.goto("about:blank");
	await deliverInbound(first.api!, {
		from: FROM,
		to: `${first.username}@${DOMAIN}`,
		subject: `Re: ${subject}`,
		text: "One more thing.",
		inReplyTo: `<${token}@e2e.test>`,
	});

	const held = await holdThreads(page);
	await page.goto(`/inbox/${openedId}`);
	await expect(bodyOf(page, openedId)).toContainText("Line 59 of the plan.", { timeout: 30_000 });
	expect(held.answered).toBe(0);
	// Framed and cleaned exactly as the fresh one, with its remote image still held back.
	const frame = article(page, openedId).locator("iframe.email-body");
	expect(await frame.getAttribute("srcdoc")).toBe(fresh);
	expect(fresh).not.toContain("hacked");
	await expect(article(page, openedId).locator("[data-remote-images]")).toBeVisible();
	expect(remote).toEqual([]);

	// Something selected in the body, a reply being written, and the pane scrolled.
	await page.getByRole("button", { name: /^Reply to Sender/ }).click();
	const editor = page.locator("[data-compose-editor] [contenteditable=true], [contenteditable=true]").first();
	await editor.click();
	await page.keyboard.type("Half a reply");
	const before = await page.evaluate((id) => {
		const pane = document.querySelector("[data-reader-scroll]")!;
		const message = pane.querySelector(`article[data-message-id="${id}"]`)!;
		const body = message.querySelector<HTMLIFrameElement>("iframe.email-body")!;
		pane.scrollTop = 200;
		(body as unknown as { marked: boolean }).marked = true;
		const range = body.contentDocument!.createRange();
		range.selectNodeContents(body.contentDocument!.querySelectorAll("p")[20]);
		body.contentWindow!.getSelection()!.addRange(range);
		return message.getBoundingClientRect().top;
	}, openedId);

	held.release();
	await expect(page.locator("[data-reader-scroll] article[data-message-id]")).toHaveCount(2, { timeout: 30_000 });
	await page.waitForTimeout(300);
	const after = await page.evaluate((id) => {
		const message = document.querySelector(`[data-reader-scroll] article[data-message-id="${id}"]`)!;
		const body = message.querySelector<HTMLIFrameElement>("iframe.email-body")!;
		return {
			top: message.getBoundingClientRect().top,
			same: (body as unknown as { marked?: boolean }).marked === true,
			selected: body.contentWindow!.getSelection()!.toString(),
		};
	}, openedId);
	expect(Math.abs(after.top - before)).toBeLessThanOrEqual(1);
	expect(after.same).toBe(true);
	expect(after.selected).toBe("Line 20 of the plan.");
	await expect(editor).toContainText("Half a reply");
	expect(errors).toEqual([]);
});

test("the server wins: a deleted message goes, a failing server leaves the copy up, and turning it off removes all", async ({
	page,
}) => {
	await start(page);
	await openAndKeep(page, openedId, "");
	await openAndKeep(page, doomedId, "Gone soon.");
	await page.goto("about:blank");
	for (const action of ["trash", "delete"]) {
		const response = await first.api!.post("/api/messages/bulk", { data: { messageIds: [doomedId], action } });
		expect(response.ok(), await response.text()).toBe(true);
	}

	const held = await holdThreads(page);
	await page.goto(`/inbox/${doomedId}`);
	await expect(article(page, doomedId)).toContainText("Gone soon.", { timeout: 30_000 });
	held.release();
	await expect(article(page, doomedId)).toHaveCount(0);
	await expect(page.getByText("Gone soon.")).toHaveCount(0);
	await expect.poll(() => keptIds(page)).toEqual([openedId]);
	await page.unrouteAll({ behavior: "ignoreErrors" });

	// A server that fails says nothing about the message: what is on screen stays.
	await page.goto("about:blank");
	await page.route(thread, (route) => route.fulfill({ status: 503, json: { error: "Try again" } }));
	const failed = page.waitForResponse((response) => thread(new URL(response.url())));
	await page.goto(`/inbox/${openedId}`);
	await failed;
	await expect(bodyOf(page, openedId)).toContainText("Line 0 of the plan.", { timeout: 30_000 });
	await page.unrouteAll({ behavior: "ignoreErrors" });

	await page.goto("/settings/inbox");
	await page.getByRole("switch", { name: "Keep mail in this browser" }).click();
	await expect.poll(() => keptIds(page)).toBeNull();
});

test("another account signing in removes the conversations and is shown none of them", async ({ page }) => {
	await start(page);
	await openAndKeep(page, openedId, "");
	await page.goto("/login?add=1");
	await waitForHydration(page);
	await page.getByLabel("Email").fill(`${second.username}@${DOMAIN}`);
	await page.getByLabel("Password").fill(AUTO_READ_ACCOUNT_PASSWORD);
	await page.getByRole("button", { name: "Sign in", exact: true }).click();
	await expect(page).toHaveURL(/\/inbox/);
	await expect.poll(() => keptIds(page)).toBeNull();

	const held = await holdThreads(page);
	await page.goto(`/inbox/${openedId}`);
	await expect.poll(() => held.asked, { timeout: 30_000 }).toBeGreaterThan(0);
	await page.waitForTimeout(500);
	await expect(article(page, openedId)).toHaveCount(0);
	held.release();
	await expect(page.getByText("Not found")).toBeVisible();
	expect(await page.locator("body").innerText()).not.toContain(subject);
});

/** A page of this origin without any of Kite's code, so nothing there cleans the storage up. */
async function emptyPage(page: Page) {
	await page.route("**/nothing-here", (route) => route.fulfill({ contentType: "text/html", body: "<p>Nothing</p>" }));
	await page.goto("/nothing-here");
}

test("a message deleted right before the tab closes, or elsewhere, leaves no text behind", async ({
	page,
	context,
}) => {
	await start(page);
	await openAndKeep(page, closedId, "Deleted in a hurry.");
	await openAndKeep(page, readElsewhereId, "Read on a phone.");
	await page.goto(`/inbox/${closedId}`);
	await expect(article(page, closedId)).toContainText("Deleted in a hurry.", { timeout: 30_000 });
	const deleted = page.waitForResponse((response) => response.url().endsWith("/api/messages/bulk"));
	await page
		.getByRole("button", { name: /^Move to trash/ })
		.first()
		.click();
	expect((await deleted).ok()).toBe(true);
	const later = await context.newPage();
	await page.close();
	await emptyPage(later);
	expect(await keptIds(later)).toEqual([readElsewhereId]);

	// Moved to Spam by another session while Kite is not open here: the Inbox the next start asks for says so.
	await later.goto("/inbox");
	await expect(later.getByText(`Elsewhere ${token}`).first()).toBeVisible({ timeout: 30_000 });
	await expect.poll(() => inKeptList(later, readElsewhereId), { timeout: 20_000 }).toBe(true);
	await emptyPage(later);
	expect(await inKeptList(later, readElsewhereId)).toBe(true);
	const spam = { messageIds: [readElsewhereId], action: "spam" };
	expect((await first.api!.post("/api/messages/bulk", { data: spam })).ok()).toBe(true);
	await later.goto("/inbox");
	await expect.poll(() => keptIds(later), { timeout: 30_000 }).toEqual([]);
	const back = { messageIds: [readElsewhereId], action: "inbox" };
	expect((await first.api!.post("/api/messages/bulk", { data: back })).ok()).toBe(true);
});

test("an old copy marks nothing as read: only the server's answer does", async ({ page }) => {
	await start(page);
	await openAndKeep(page, readElsewhereId, "Read on a phone.");
	const writes: string[] = [];
	page.on("request", (request) => {
		const { pathname } = new URL(request.url());
		if (request.method() !== "GET" && pathname.startsWith("/api/")) writes.push(`${request.method()} ${pathname}`);
	});
	// The copy says unread, whatever the server knows.
	await emptyPage(page);
	await page.evaluate(
		() =>
			new Promise<void>((resolve, reject) => {
				const open = indexedDB.open("kite-local-mail");
				open.onerror = () => reject(open.error);
				open.onsuccess = () => {
					const write = open.result.transaction("conversations", "readwrite");
					const store = write.objectStore("conversations");
					const all = store.getAll();
					all.onsuccess = () => {
						for (const row of all.result)
							store.put({ ...row, body: row.body.replaceAll('"read":true', '"read":false') });
					};
					write.oncomplete = () => {
						open.result.close();
						resolve();
					};
				};
			}),
	);
	const unread = { messageIds: [readElsewhereId], action: "unread" };
	expect((await first.api!.post("/api/messages/bulk", { data: unread })).ok()).toBe(true);
	const held = await holdThreads(page);
	await page.goto(`/inbox/${readElsewhereId}`);
	await expect(article(page, readElsewhereId)).toContainText("Read on a phone.", { timeout: 30_000 });
	await page.waitForTimeout(1_500);
	expect(held.answered).toBe(0);
	expect(writes).toEqual([]);
	held.release();
	await expect.poll(() => writes).toContain(`POST /api/messages/${readElsewhereId}/read`);
});

test("a chosen mailbox that is gone takes its conversations along, and the others stay", async ({ page }) => {
	const { domains } = (await (await admin.get("/api/domains")).json()) as { domains: { id: string }[] };
	const localPart = `lost-${token}`;
	const created = await admin.post("/api/mailboxes", {
		data: { domainId: domains[0]!.id, localPart, displayName: "Visitors", ownerUserId: first.id },
	});
	expect(created.ok(), await created.text()).toBe(true);
	const lost = ((await created.json()) as { id: string }).id;
	await turnScreenerOff(first.api!, lost);
	const mail = { from: FROM, to: `${localPart}@${DOMAIN}`, subject: `Visit ${token}`, text: "Only for visitors." };
	const lostId = (await deliverInbound(first.api!, mail)).id;

	await start(page);
	await openAndKeep(page, openedId, "");
	await openAndKeep(page, lostId, "Only for visitors.");
	// Chosen, on its own list, when it goes.
	await page.evaluate((id) => {
		localStorage.setItem("selected-mailbox-id", id);
		localStorage.setItem("kite-all-mailboxes", "false");
	}, lost);
	await page.goto("/inbox");
	await expect(page.getByText(`Visit ${token}`).first()).toBeVisible({ timeout: 30_000 });
	const removed = await admin.delete(`/api/mailboxes/${lost}`);
	expect(removed.ok(), await removed.text()).toBe(true);
	// Its list is refused, which is what makes the page ask which mailboxes there are.
	await page.evaluate(() =>
		window.dispatchEvent(new CustomEvent("kite:messages-changed", { detail: { changedIds: [] } })),
	);
	await expect.poll(() => keptIds(page), { timeout: 20_000 }).toEqual([openedId]);
	await expect(page.getByText(subject).first()).toBeVisible();
	await expect(page.getByText(`Visit ${token}`)).toHaveCount(0);

	await page.goto(`/inbox/${lostId}`);
	await expect(page.getByText("Not found")).toBeVisible({ timeout: 30_000 });
	await expect(page.getByText("Only for visitors.")).toHaveCount(0);
});
