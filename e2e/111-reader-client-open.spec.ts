import { expect, test, type Page, type Request } from "@playwright/test";
import { STORAGE_STATE, SUPPORT_ADDRESS } from "./support/constants";
import { apiContext, deliverInbound, openMessage, uniqueToken, waitForStartupScreen } from "./support/helpers";

// Opening a message is only a new address: the folder layout draws the reader for it, with one request for the
// message and its conversation, and no server navigation (no RSC payload). Deep links, reloads, Back and Forward,
// the keyboard and the phone layout go on working.

type Delivered = { subject: string; id: string };

async function deliverMany(label: string, count: number): Promise<Delivered[]> {
	const api = await apiContext(STORAGE_STATE);
	const token = uniqueToken();
	const delivered: Delivered[] = [];
	for (let index = 0; index < count; index++) {
		const subject = `${label} ${index} ${token}`;
		const message = await deliverInbound(api, {
			from: `"Open Sender" <${uniqueToken("open")}@outside.test>`,
			to: SUPPORT_ADDRESS,
			subject,
			text: `Body of ${subject}.`,
		});
		delivered.push({ subject, id: message.id });
	}
	await api.dispose();
	return delivered;
}

/** An RSC payload, or a full page load of the main frame. */
function isServerNavigation(request: Request): boolean {
	const url = new URL(request.url());
	return (
		!!request.headers()["rsc"] ||
		url.searchParams.has("_rsc") ||
		url.pathname.endsWith(".rsc") ||
		(request.isNavigationRequest() && request.frame().parentFrame() === null)
	);
}

/** Records RSC fetches and the message API calls from now on. */
function watchRequests(page: Page) {
	const navigations: string[] = [];
	const messageCalls: string[] = [];
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (isServerNavigation(request)) navigations.push(url.pathname);
		else if (url.pathname.startsWith("/api/messages/msg_") || url.pathname.startsWith("/api/contacts/avatar"))
			messageCalls.push(`${url.pathname}${url.search}`);
	});
	return { navigations, messageCalls };
}

const heading = (page: Page, subject: string) => page.getByRole("heading", { level: 1, name: subject });

function row(page: Page, subject: string) {
	return page
		.getByRole("main")
		.locator("[data-message-row]")
		.filter({ has: page.getByText(subject, { exact: true }) })
		.getByRole("link")
		.first();
}

test("a message opens with one request and no server navigation, and Back and Forward follow", async ({ page }) => {
	const [older, newer] = await deliverMany("Client open", 2);
	await page.goto("/inbox");
	await expect(row(page, newer.subject)).toBeVisible();
	await page.waitForLoadState("networkidle");
	const watched = watchRequests(page);

	await openMessage(page, older.subject);
	await expect(page).toHaveURL(new RegExp(`/inbox/${older.id}$`));
	await expect(heading(page, older.subject)).toBeVisible();
	await expect(page.getByRole("main").getByText(`Body of ${older.subject}.`)).toBeVisible();
	await page.waitForLoadState("networkidle");
	// The message and its conversation come in one request; the separate detail call is gone, and a sender
	// without a picture costs no avatar request.
	const ownCalls = watched.messageCalls.filter((call) => call.includes(older.id));
	expect(ownCalls).toContain(`/api/messages/${older.id}/thread?detail=1`);
	expect(ownCalls).not.toContain(`/api/messages/${older.id}`);
	expect(ownCalls.filter((call) => call.startsWith(`/api/messages/${older.id}/thread`))).toHaveLength(1);
	// The click marked it read; the reader's request, started by the same click, does not mark it again.
	expect(ownCalls).not.toContain(`/api/messages/${older.id}/read`);
	expect(watched.messageCalls.filter((call) => call.startsWith("/api/contacts/avatar"))).toEqual([]);

	await openMessage(page, newer.subject);
	await expect(page).toHaveURL(new RegExp(`/inbox/${newer.id}$`));
	await expect(heading(page, newer.subject)).toBeVisible();

	await page.goBack();
	await expect(page).toHaveURL(new RegExp(`/inbox/${older.id}$`));
	await expect(heading(page, older.subject)).toBeVisible();
	await page.goBack();
	await expect(page).toHaveURL(/\/inbox$/);
	await expect(page.getByTestId("reading-pane-empty")).toBeVisible();
	await page.goForward();
	await expect(heading(page, older.subject)).toBeVisible();
	expect(watched.navigations).toEqual([]);
});

test("a deep link and a reload open the message, and the list opens the next one in place", async ({ page }) => {
	const [first, second] = await deliverMany("Deep link", 2);
	await page.goto(`/inbox/${first.id}`);
	await expect(heading(page, first.subject)).toBeVisible();
	await page.reload();
	await expect(heading(page, first.subject)).toBeVisible();
	await expect(row(page, second.subject)).toBeVisible();
	const watched = watchRequests(page);

	await openMessage(page, second.subject);
	await expect(heading(page, second.subject)).toBeVisible();
	await page.goBack();
	await expect(heading(page, first.subject)).toBeVisible();
	expect(watched.navigations).toEqual([]);
});

test("the keyboard moves between emails without a server navigation", async ({ page }) => {
	const [a, b, c] = await deliverMany("Keys open", 3);
	await page.goto("/inbox");
	await expect(row(page, c.subject)).toBeVisible();
	await page.waitForLoadState("networkidle");
	await waitForStartupScreen(page);
	const watched = watchRequests(page);

	await row(page, b.subject).focus();
	await page.keyboard.press("Enter");
	await expect(heading(page, b.subject)).toBeVisible();
	await page.keyboard.press("j");
	await expect(page).toHaveURL(new RegExp(`/inbox/${a.id}$`));
	await expect(heading(page, a.subject)).toBeVisible();
	await page.keyboard.press("k");
	await expect(heading(page, b.subject)).toBeVisible();
	await page.goBack();
	await expect(heading(page, a.subject)).toBeVisible();
	expect(watched.navigations).toEqual([]);
});

test.describe("phone", () => {
	test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

	test("the list and the reader take turns, with Back and the back button", async ({ page }) => {
		const [message, other] = await deliverMany("Phone open", 2);
		await page.goto("/inbox");
		await expect(row(page, message.subject)).toBeVisible();
		await page.waitForLoadState("networkidle");
		const watched = watchRequests(page);

		await openMessage(page, message.subject);
		await expect(heading(page, message.subject)).toBeVisible();
		await expect(row(page, other.subject)).toHaveCount(0);
		await page.goBack();
		await expect(row(page, other.subject)).toBeVisible();
		await page.goForward();
		await expect(heading(page, message.subject)).toBeVisible();
		await page.getByRole("button", { name: "Back to Inbox" }).click();
		await expect(page).toHaveURL(/\/inbox$/);
		await expect(row(page, other.subject)).toBeVisible();
		expect(watched.navigations).toEqual([]);

		// A message loaded on its own address goes back to the list too.
		await page.goto(`/inbox/${other.id}`);
		await expect(heading(page, other.subject)).toBeVisible();
		await page.getByRole("button", { name: "Back to Inbox" }).click();
		await expect(row(page, message.subject)).toBeVisible();
	});
});
