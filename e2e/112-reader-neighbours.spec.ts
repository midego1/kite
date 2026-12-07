import { expect, test, type Page } from "@playwright/test";
import { STORAGE_STATE, SUPPORT_ADDRESS } from "./support/constants";
import { apiContext, deliverInbound, openMessage, uniqueToken } from "./support/helpers";

// Newer and Older (k and j) ask only for the open message's two neighbours, never for the whole folder, and the
// Inbox asks for nothing until a message is open. The order is unchanged: unread mail first, newest first, then
// read mail; a message opened while unread keeps its place for the rest of the visit.

type Delivered = { subject: string; id: string };

/** Three new messages, oldest first, with the middle one already read. */
async function deliverThree(label: string): Promise<[Delivered, Delivered, Delivered]> {
	const api = await apiContext(STORAGE_STATE);
	const token = uniqueToken();
	const delivered: Delivered[] = [];
	for (const name of ["oldest", "read", "newest"]) {
		// A second apart: mail of the same second is ordered by its random id, as the list orders it.
		if (delivered.length) await new Promise((resolve) => setTimeout(resolve, 1_100));
		const subject = `${label} ${name} ${token}`;
		const message = await deliverInbound(api, {
			from: `"Neighbour Sender" <${uniqueToken("next")}@outside.test>`,
			to: SUPPORT_ADDRESS,
			subject,
			text: `Body of ${subject}.`,
		});
		delivered.push({ subject, id: message.id });
	}
	const read = await api.post("/api/messages/bulk", { data: { action: "read", messageIds: [delivered[1].id] } });
	expect(read.ok()).toBe(true);
	await api.dispose();
	return delivered as [Delivered, Delivered, Delivered];
}

/** The neighbours requests from now on, with the size of each answer. */
function watchNavigation(page: Page) {
	const requests: { url: URL; bytes: Promise<number> }[] = [];
	page.on("response", (response) => {
		const url = new URL(response.url());
		if (url.pathname !== "/api/messages/navigation") return;
		requests.push({ url, bytes: response.body().then((body) => body.length) });
	});
	return requests;
}

const heading = (page: Page, subject: string) => page.getByRole("heading", { level: 1, name: subject });

test("Newer and Older ask for two neighbours only, unread first, and keep an opened message in its place", async ({
	page,
}) => {
	const [oldest, read, newest] = await deliverThree("Neighbours");
	const requests = watchNavigation(page);
	await page.goto("/inbox");
	await expect(page.getByRole("main").getByText(newest.subject, { exact: true })).toBeVisible();
	await page.waitForLoadState("networkidle");
	// The Inbox alone asks for no neighbours.
	expect(requests).toHaveLength(0);

	await openMessage(page, newest.subject);
	await expect(heading(page, newest.subject)).toBeVisible();
	// The newest unread message has nothing newer; Older skips the read one for the next unread one.
	await expect(page.getByRole("button", { name: "Newer email" })).toBeDisabled();
	await expect(page.getByRole("button", { name: "Older email" })).toBeEnabled();
	await page.keyboard.press("j");
	await expect(page).toHaveURL(new RegExp(`/inbox/${oldest.id}$`));
	await expect(heading(page, oldest.subject)).toBeVisible();

	// The first message was read when it opened, and still comes back with Newer.
	await expect(page.getByRole("button", { name: "Newer email" })).toBeEnabled();
	await page.keyboard.press("k");
	await expect(page).toHaveURL(new RegExp(`/inbox/${newest.id}$`));
	await expect(heading(page, newest.subject)).toBeVisible();

	// The read message's own neighbours: nothing read is newer, so Newer leads back to the unread ones.
	await openMessage(page, read.subject);
	await expect(heading(page, read.subject)).toBeVisible();
	await expect(page.getByRole("button", { name: "Newer email" })).toBeEnabled();

	await page.waitForLoadState("networkidle");
	expect(requests.length).toBeGreaterThan(0);
	for (const request of requests) {
		expect(request.url.searchParams.get("messageId")).toMatch(/^msg_/);
		expect(await request.bytes).toBeLessThan(200);
	}
	// Every message this visit opened while unread is sent along, so reading it moves nothing.
	const last = requests.at(-1)!.url.searchParams.get("unread")?.split(",") ?? [];
	expect(last).toEqual(expect.arrayContaining([newest.id, oldest.id]));
});

test("j pressed twice before the neighbours are known moves two messages", async ({ page }) => {
	const [oldest, , newest] = await deliverThree("Queued steps");
	await page.goto("/inbox");
	await expect(page.getByRole("main").getByText(newest.subject, { exact: true })).toBeVisible();
	// The newest one's neighbours are held back until both presses are made, so both come before the answer.
	let release = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	await page.route("**/api/messages/navigation?*", async (route) => {
		if (new URL(route.request().url()).searchParams.get("messageId") === newest.id) await held;
		await route.continue();
	});
	// What the reader was told comes after the oldest one. It may be told twice: an answer from a server that had
	// already counted the message read is asked again, and only the second is used.
	const afterOldest: string[] = [];
	page.on("response", async (response) => {
		const url = new URL(response.url());
		if (url.pathname !== "/api/messages/navigation" || url.searchParams.get("messageId") !== oldest.id) return;
		const { nextId } = (await response.json()) as { nextId: string | null };
		if (nextId) afterOldest.push(nextId);
	});
	await openMessage(page, newest.subject);
	await expect(heading(page, newest.subject)).toBeVisible();
	await page.keyboard.press("j");
	await page.keyboard.press("j");
	// Still on the newest one: nothing is known yet.
	await expect(page).toHaveURL(new RegExp(`/inbox/${newest.id}$`));
	release();
	// The first press steps to the next unread message, the oldest one, and the second from there to whatever its
	// neighbours say comes after it.
	await expect
		.poll(() => afterOldest.some((id) => page.url().endsWith(`/inbox/${id}`)), {
			message: "moved on from the oldest one",
		})
		.toBe(true);
});

test.describe("phone", () => {
	test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

	test("the reader's Older and Newer buttons move between messages", async ({ page }) => {
		const [oldest, , newest] = await deliverThree("Phone neighbours");
		await page.goto("/inbox");
		await expect(page.getByRole("main").getByText(newest.subject, { exact: true })).toBeVisible();
		await openMessage(page, newest.subject);
		await expect(heading(page, newest.subject)).toBeVisible();
		await page.getByRole("button", { name: "Older email" }).click();
		await expect(heading(page, oldest.subject)).toBeVisible();
		await expect(page).toHaveURL(new RegExp(`/inbox/${oldest.id}$`));
		await page.getByRole("button", { name: "Newer email" }).click();
		await expect(heading(page, newest.subject)).toBeVisible();
	});
});
