import { expect, test, type Page } from "@playwright/test";
import { STORAGE_STATE, SUPPORT_ADDRESS } from "./support/constants";
import { apiContext, deliverInbound, uniqueToken } from "./support/helpers";
import { chooseReaderReport } from "./support/reader-menu";

// Once the open message leaves the list (Trash, a spam report, ...), the reader changes at once, in list and
// conversation view, and Undo puts the message back in the list. From the reader's own toolbar it goes on to the
// next message, the one Older opens (upstream Mailflare #286); from a row, or with nothing left to go on to, it
// goes back to the empty pane. The reader used to wait for the route change to the list, which can take a while on
// a deployed Worker, so it kept showing the message.

const EMPTY_READER = "Select a message to read";
/** How long the list route's server payload is held back, standing in for a slow deployed Worker. */
const SLOW_NAVIGATION_MS = 8_000;

/** Holds back the RSC fetch of the list route (not the API calls), so a reader that waits for it stays open. */
async function slowListNavigation(page: Page, path = "/inbox") {
	await page.route(
		(url) => url.pathname === path || url.pathname.startsWith(`${path}/`),
		async (route) => {
			if (route.request().resourceType() !== "document")
				await new Promise((resolve) => setTimeout(resolve, SLOW_NAVIGATION_MS));
			await route.continue();
		},
	);
}

async function deliver(label: string) {
	const api = await apiContext(STORAGE_STATE);
	const subject = `${label} ${uniqueToken()}`;
	const message = await deliverInbound(api, {
		from: `"Reader Sender" <${uniqueToken("rd")}@outside.test>`,
		to: SUPPORT_ADDRESS,
		subject,
		text: `Body of ${label}.`,
	});
	return { api, subject, id: message.id };
}

/** Two new messages a second apart: the newer one is opened, and the older one comes right below it. */
async function deliverPair(label: string) {
	const older = await deliver(`${label} older`);
	await older.api.dispose();
	// A second apart: mail of the same second is ordered by its random id, as the list orders it.
	await new Promise((resolve) => setTimeout(resolve, 1_100));
	const newer = await deliver(`${label} newer`);
	return { api: newer.api, newer, older };
}

/**
 * Server navigations (an RSC payload or a page load) and message API calls from now on: going on to the next
 * message is no navigation, and asks for the next message once, as opening it from the list does.
 */
function watchRequests(page: Page) {
	const navigations: string[] = [];
	const messageCalls: string[] = [];
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (
			request.headers()["rsc"] ||
			url.searchParams.has("_rsc") ||
			url.pathname.endsWith(".rsc") ||
			(request.isNavigationRequest() && request.frame().parentFrame() === null)
		)
			navigations.push(url.pathname);
		else if (request.method() === "GET" && url.pathname.startsWith("/api/messages/msg_"))
			messageCalls.push(`${url.pathname}${url.search}`);
	});
	return { navigations, messageCalls };
}

/**
 * Opens the newer message from the list and answers the id Older (j) would open from it, as the reader's own
 * neighbours request answered it: other specs deliver mail too, so it need not be the older message of the pair.
 */
async function openNewerFromList(page: Page, subject: string, id: string): Promise<string> {
	const neighbours = page.waitForResponse((response) => {
		const url = new URL(response.url());
		return (
			url.pathname === "/api/messages/navigation" &&
			url.searchParams.get("messageId") === id &&
			!url.searchParams.has("count")
		);
	});
	await openFromList(page, subject);
	const { nextId } = (await (await neighbours).json()) as { nextId: string | null };
	expect(nextId).toBeTruthy();
	return nextId!;
}

/** The reader shows the next message at once, without waiting for any route, and the moved one is gone. */
async function expectAdvancedTo(page: Page, nextId: string, left: string) {
	await expect(page).toHaveURL(new RegExp(`/inbox/${nextId}$`), { timeout: SLOW_NAVIGATION_MS / 2 });
	await expect(page.getByRole("heading", { level: 1 })).toBeVisible({ timeout: SLOW_NAVIGATION_MS / 2 });
	await expect(page.getByRole("heading", { name: left })).toHaveCount(0);
	await expect(page.getByText(EMPTY_READER)).toHaveCount(0);
	expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false);
}

async function statusOf(api: Awaited<ReturnType<typeof apiContext>>, id: string) {
	const response = await api.get(`/api/messages/${id}`);
	return ((await response.json()) as { message?: { status: string } }).message?.status;
}

const rows = (page: Page, subject: string) => page.getByRole("main").locator("div.group").filter({ hasText: subject });

async function openFromList(page: Page, subject: string) {
	await page.goto("/inbox");
	await rows(page, subject).first().click();
	await expect(page.getByRole("heading", { name: subject })).toBeVisible();
	await expect(page.getByText(EMPTY_READER)).toHaveCount(0);
	await slowListNavigation(page);
}

/**
 * The reader is empty well before the slow list route could have answered, and the keyboard focus moved to the
 * list instead of being dropped on the page.
 */
async function expectReaderEmpty(page: Page, subject: string) {
	await expect(page.getByText(EMPTY_READER)).toBeVisible({ timeout: SLOW_NAVIGATION_MS / 2 });
	await expect(page.getByRole("heading", { name: subject })).toHaveCount(0);
	await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('[role="list"]'))).toBe(true);
}

for (const view of ["conversation", "list"] as const) {
	test.describe(`${view} view`, () => {
		test.beforeEach(async ({ page }) => {
			await page.addInitScript(
				(value) => localStorage.setItem("kite-conversation-view", value),
				view === "conversation" ? "on" : "off",
			);
		});

		test("Move to trash in the reader opens the next message at once, and Undo puts the message back", async ({
			page,
		}) => {
			const { api, newer } = await deliverPair(`Reader trash ${view}`);
			try {
				// Counted over the whole test: the next message is fetched ahead while this one is open.
				const conversations: string[] = [];
				page.on("request", (request) => {
					const url = new URL(request.url());
					if (url.pathname.endsWith("/thread") && url.searchParams.get("detail") === "1")
						conversations.push(url.pathname.split("/")[3]!);
				});
				const nextId = await openNewerFromList(page, newer.subject, newer.id);
				const watched = watchRequests(page);
				await page.getByRole("button", { name: /^Move to trash/ }).click();
				const toast = page.getByRole("status").filter({ hasText: "Message moved to Trash" });
				await expect(toast).toBeVisible();
				await expectAdvancedTo(page, nextId, newer.subject);
				await expect(rows(page, newer.subject)).toHaveCount(0);
				// Going on is no navigation, and asks only what opening the message with j asks: its conversation, then
				// the reader's own summary, notes and read-state calls.
				const nextCalls = () =>
					watched.messageCalls
						.filter((call) => call.startsWith(`/api/messages/${nextId}/`))
						.map((call) => call.slice(`/api/messages/${nextId}/`.length));
				await expect.poll(() => nextCalls().some((call) => /^(summary|notes)\b/.test(call))).toBe(true);
				await page.waitForTimeout(1_000);
				expect(watched.navigations).toEqual([]);
				// The conversation of the next message: once ahead, while the message before it was open, and once by
				// the reader that went on to it, since the move changed the mail. Never none, never a third.
				const asked = conversations.filter((id) => id === nextId).length;
				expect(asked).toBeGreaterThanOrEqual(1);
				expect(asked).toBeLessThanOrEqual(2);
				for (const call of nextCalls()) expect(call).toMatch(/^(thread|summary|notes)\b/);

				await toast.getByRole("button", { name: "Undo" }).click();
				await expect.poll(() => statusOf(api, newer.id)).toBe("received");
				await expect(rows(page, newer.subject)).toHaveCount(1);
				// Undo leaves the reader where it went on to.
				await expect(page).toHaveURL(new RegExp(`/inbox/${nextId}$`));
			} finally {
				await api.dispose();
			}
		});

		test("Report spam in the reader opens the next message and removes the row", async ({ page }) => {
			const { api, newer } = await deliverPair(`Reader spam ${view}`);
			try {
				const nextId = await openNewerFromList(page, newer.subject, newer.id);
				await chooseReaderReport(page);
				await page
					.getByRole("alertdialog", { name: "Report as spam?" })
					.getByRole("button", { name: "Report spam" })
					.click();
				await expectAdvancedTo(page, nextId, newer.subject);
				await expect(rows(page, newer.subject)).toHaveCount(0);
				await expect.poll(() => statusOf(api, newer.id)).toBe("spam");
			} finally {
				await api.dispose();
			}
		});
	});
}

test("trashing the open message from its row empties the reader too", async ({ page }) => {
	const { api, subject } = await deliver("Row trash");
	try {
		await openFromList(page, subject);
		const row = rows(page, subject).first();
		await row.hover();
		await row.getByRole("button", { name: "Trash", exact: true }).click();
		await expectReaderEmpty(page, subject);
		await expect(rows(page, subject)).toHaveCount(0);
	} finally {
		await api.dispose();
	}
});

test("the focus hand-off waits for a row that is still in the list after the move", async ({ page }) => {
	const { api, subject } = await deliver("Slow row trash");
	try {
		await openFromList(page, subject);
		// The list refetch after the move is held back, so the trashed row (with the focused Trash button) stays in
		// the list well after the left-view event; the focus must still end up in the list once the row has gone.
		let held = 0;
		await page.route(
			(url) => url.pathname === "/api/messages",
			async (route) => {
				if (route.request().method() === "GET" && held++ === 0)
					await new Promise((resolve) => setTimeout(resolve, 1_500));
				await route.continue();
			},
		);
		const row = rows(page, subject).first();
		await row.hover();
		await row.getByRole("button", { name: "Trash", exact: true }).click();
		await expect(page.getByText(EMPTY_READER)).toBeVisible({ timeout: SLOW_NAVIGATION_MS / 2 });
		// Still in the list while the refetch is held, and the page did not steal the focus meanwhile.
		await expect(row).toBeVisible();
		expect(await page.evaluate(() => document.activeElement?.closest('[role="list"]') !== null)).toBe(true);
		await expect(rows(page, subject)).toHaveCount(0);
		await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('[role="list"]'))).toBe(true);
		expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false);
	} finally {
		await api.dispose();
	}
});

test("trashing a deep-linked older message of a conversation goes on to the next row and hands it the focus", async ({
	page,
}) => {
	await page.addInitScript(() => localStorage.setItem("kite-conversation-view", "on"));
	const api = await apiContext(STORAGE_STATE);
	const token = uniqueToken("deep");
	const subject = `Deep link ${token}`;
	const from = `"Reader Sender" <${token}@outside.test>`;
	const messageId = `<${token}-first@outside.test>`;
	try {
		// A message below the conversation, so the focus has a row to go to.
		const neighbour = await deliverInbound(api, {
			from,
			to: SUPPORT_ADDRESS,
			subject: `Neighbour ${token}`,
			text: "Below.",
		});
		const first = await deliverInbound(api, { from, to: SUPPORT_ADDRESS, subject, text: "First.", messageId });
		const reply = await deliverInbound(api, {
			from,
			to: SUPPORT_ADDRESS,
			subject: `Re: ${subject}`,
			text: "Second.",
			inReplyTo: messageId,
		});
		expect(reply.threadId).toBe(first.threadId);

		// The row stands for the conversation and is keyed by the reply; the link opens the older message.
		await page.goto(`/inbox/${first.id}`);
		await expect(rows(page, `Re: ${subject}`)).toHaveCount(1);
		await expect(page.getByText(EMPTY_READER)).toHaveCount(0);
		await page.getByRole("button", { name: /^Move to trash/ }).click();
		// The reader goes on to the row below the conversation, as Older would.
		await expect(page).toHaveURL(new RegExp(`/inbox/${neighbour.id}$`));
		await expect(page.getByRole("heading", { name: `Neighbour ${token}` })).toBeVisible();
		await expect(rows(page, `Re: ${subject}`)).toHaveCount(0);
		await expect
			.poll(() => Promise.all([statusOf(api, first.id), statusOf(api, reply.id)]))
			.toEqual(["trash", "trash"]);
		// The focus lands on the row below the conversation, not just somewhere in the list.
		await expect
			.poll(() =>
				page.evaluate(() => document.activeElement?.closest("[data-message-row]")?.getAttribute("data-message-row")),
			)
			.toBe(neighbour.id);
	} finally {
		await api.dispose();
	}
});

test("with nothing left to go on to, Move to trash in the reader empties the reader", async ({ page }) => {
	const api = await apiContext(STORAGE_STATE);
	const token = uniqueToken("last");
	try {
		const { mailboxes } = (await (await api.get("/api/mailboxes")).json()) as {
			mailboxes: { id: string; localPart: string; hostname: string }[];
		};
		const mailboxId = mailboxes.find((mailbox) => `${mailbox.localPart}@${mailbox.hostname}` === SUPPORT_ADDRESS)!.id;
		const created = await api.post("/api/folders", { data: { mailboxId, name: `Last ${token}` } });
		expect(created.ok()).toBe(true);
		const folder = (await created.json()) as { id: string };
		const only = await deliver(`Only one ${token}`);
		await only.api.dispose();
		const { subject, id } = only;
		const filed = await api.post("/api/messages/bulk", {
			data: { action: "folder", folderId: folder.id, messageIds: [id] },
		});
		expect(filed.ok()).toBe(true);

		await page.goto(`/folders/${folder.id}/${id}`);
		await expect(page.getByRole("heading", { name: subject })).toBeVisible();
		// Newer and Older know there is nothing on either side before the move.
		await expect(page.getByRole("button", { name: "Older email" })).toBeDisabled();
		await slowListNavigation(page, `/folders/${folder.id}`);
		await page.getByRole("button", { name: /^Move to trash/ }).click();
		await expectReaderEmpty(page, subject);
		await expect(page).toHaveURL(new RegExp(`/folders/${folder.id}$`));
		await expect.poll(() => statusOf(api, id)).toBe("trash");
	} finally {
		await api.dispose();
	}
});

test("under a search, Move to trash in the reader never opens a message the search does not show", async ({ page }) => {
	const token = uniqueToken("srch");
	const oldHit = await deliver(`Searched alpha ${token}`);
	await oldHit.api.dispose();
	await new Promise((resolve) => setTimeout(resolve, 1_100));
	const miss = await deliver(`Searched beta ${token}`);
	await miss.api.dispose();
	await new Promise((resolve) => setTimeout(resolve, 1_100));
	const { api, subject, id } = await deliver(`Searched alpha ${token}`);
	try {
		await page.goto(`/inbox?q=${encodeURIComponent(`alpha ${token}`)}`);
		await expect(rows(page, miss.subject)).toHaveCount(0);
		await expect(rows(page, oldHit.subject)).toHaveCount(1);
		// Newer and Older walk the whole Inbox, so the open message's Older neighbour is one the search hides.
		const neighbours = page.waitForResponse((response) => {
			const url = new URL(response.url());
			return (
				url.pathname === "/api/messages/navigation" &&
				url.searchParams.get("messageId") === id &&
				!url.searchParams.has("count")
			);
		});
		await rows(page, subject).first().click();
		await expect(page.getByRole("heading", { name: subject })).toBeVisible();
		const { nextId } = (await (await neighbours).json()) as { nextId: string | null };
		expect(nextId).toBeTruthy();
		expect(nextId).not.toBe(oldHit.id);

		await page.getByRole("button", { name: /^Move to trash/ }).click();
		await expect.poll(() => statusOf(api, id)).toBe("trash");
		await expect(page.getByText(EMPTY_READER)).toBeVisible();
		await expect(page).not.toHaveURL(new RegExp(nextId!));
		await expect(page.getByRole("heading", { name: miss.subject })).toHaveCount(0);
		await expect(rows(page, oldHit.subject)).toHaveCount(1);
	} finally {
		await api.dispose();
	}
});
