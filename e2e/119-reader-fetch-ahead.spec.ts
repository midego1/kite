import { expect, test } from "@playwright/test";
import { STORAGE_STATE, SUPPORT_ADDRESS } from "./support/constants";
import { apiContext, deliverInbound, openMessage, uniqueToken } from "./support/helpers";

// An open message fetches the two messages next to it ahead (each with its conversation and its own neighbours), so
// a step to either shows at once. It must stop there: nothing is asked for the neighbours' neighbours, each request
// goes out once, and a message fetched ahead stays unread until someone opens it.

type Delivered = { subject: string; id: string };

/** Three unread messages, oldest first. */
async function deliverThree(label: string): Promise<[Delivered, Delivered, Delivered]> {
	const api = await apiContext(STORAGE_STATE);
	const token = uniqueToken();
	const delivered: Delivered[] = [];
	for (const name of ["oldest", "middle", "newest"]) {
		// A second apart: mail of the same second is ordered by its random id, as the list orders it.
		if (delivered.length) await new Promise((resolve) => setTimeout(resolve, 1_100));
		const subject = `${label} ${name} ${token}`;
		const message = await deliverInbound(api, {
			from: `"Ahead Sender" <${uniqueToken("ahead")}@outside.test>`,
			to: SUPPORT_ADDRESS,
			subject,
			text: `Body of ${subject}.`,
		});
		delivered.push({ subject, id: message.id });
	}
	await api.dispose();
	return delivered as [Delivered, Delivered, Delivered];
}

test("the open message fetches its two neighbours ahead, none of theirs, and leaves them unread", async ({ page }) => {
	const [oldest, middle, newest] = await deliverThree("Fetch ahead");
	await page.goto("/inbox");
	await expect(page.getByRole("main").getByText(newest.subject, { exact: true })).toBeVisible();
	await page.waitForLoadState("networkidle");

	// Every conversation and neighbours request from here on, by the message it is about.
	const threads: string[] = [];
	const neighbours: string[] = [];
	page.on("request", (request) => {
		const url = new URL(request.url());
		const thread = /^\/api\/messages\/(msg_[^/]+)\/thread$/.exec(url.pathname);
		if (thread && url.searchParams.get("detail") === "1") threads.push(thread[1]!);
		if (url.pathname === "/api/messages/navigation" && !url.searchParams.has("count"))
			neighbours.push(url.searchParams.get("messageId") ?? "");
	});
	// What the reader is told comes before and after the open message: other specs deliver mail too.
	const answered = page.waitForResponse((response) => {
		const url = new URL(response.url());
		return (
			url.pathname === "/api/messages/navigation" &&
			url.searchParams.get("messageId") === middle.id &&
			!url.searchParams.has("count")
		);
	});
	await openMessage(page, middle.subject);
	await expect(page.getByRole("heading", { level: 1, name: middle.subject })).toBeVisible();
	const { nextId, previousId } = (await (await answered).json()) as {
		nextId: string | null;
		previousId: string | null;
	};
	expect(nextId).toBe(oldest.id);
	expect(previousId).toBe(newest.id);

	await expect.poll(() => [oldest.id, newest.id].every((id) => threads.includes(id))).toBe(true);
	// Long enough for anything a neighbour's answer could set off.
	await page.waitForTimeout(2_000);
	await page.waitForLoadState("networkidle");

	// The open message once, each neighbour once, and no other message at all.
	expect([...threads].sort()).toEqual([middle.id, oldest.id, newest.id].sort());
	// The open message's neighbours (asked again at most once, when the server had already counted it read), and
	// each neighbour's own, once.
	expect(neighbours.length).toBeLessThanOrEqual(4);
	expect(neighbours.filter((id) => id === oldest.id)).toHaveLength(1);
	expect(neighbours.filter((id) => id === newest.id)).toHaveLength(1);
	expect(neighbours.filter((id) => ![middle.id, oldest.id, newest.id].includes(id))).toEqual([]);

	// Only the message that was opened is read.
	const api = await apiContext(STORAGE_STATE);
	const readOf = async (id: string) =>
		((await (await api.get(`/api/messages/${id}`)).json()) as { message?: { read: boolean } }).message?.read;
	await expect.poll(() => readOf(middle.id)).toBe(true);
	expect(await readOf(oldest.id)).toBe(false);
	expect(await readOf(newest.id)).toBe(false);
	await api.dispose();

	// A step to a neighbour shows it without waiting for the server: its conversation request is held back.
	let release = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	await page.route(`**/api/messages/${oldest.id}/thread?*`, async (route) => {
		await held;
		await route.continue();
	});
	await page.keyboard.press("j");
	await expect(page).toHaveURL(new RegExp(`/inbox/${oldest.id}$`));
	await expect(page.getByRole("heading", { level: 1, name: oldest.subject })).toBeVisible();
	await expect(page.getByRole("main").getByText(`Body of ${oldest.subject}.`)).toBeVisible();
	release();
});

test("with data saving on, only the open message is asked for", async ({ page }) => {
	await page.addInitScript(() =>
		Object.defineProperty(navigator, "connection", { configurable: true, value: { saveData: true } }),
	);
	const [, middle, newest] = await deliverThree("Fetch ahead saving");
	await page.goto("/inbox");
	await expect(page.getByRole("main").getByText(newest.subject, { exact: true })).toBeVisible();
	await page.waitForLoadState("networkidle");
	expect(
		await page.evaluate(() => (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData),
	).toBe(true);

	const threads: string[] = [];
	const neighbours: string[] = [];
	page.on("request", (request) => {
		const url = new URL(request.url());
		const thread = /^\/api\/messages\/(msg_[^/]+)\/thread$/.exec(url.pathname);
		if (thread && url.searchParams.get("detail") === "1") threads.push(thread[1]!);
		if (url.pathname === "/api/messages/navigation" && !url.searchParams.has("count"))
			neighbours.push(url.searchParams.get("messageId") ?? "");
	});
	await openMessage(page, middle.subject);
	await expect(page.getByRole("heading", { level: 1, name: middle.subject })).toBeVisible();
	// Older and Newer are known, so a fetch-ahead would have started by now.
	await expect(page.getByRole("button", { name: "Older email" })).toBeEnabled();
	await page.waitForTimeout(2_000);
	await page.waitForLoadState("networkidle");

	// Its own conversation and its own neighbours: nothing about the messages next to it.
	expect(threads).toEqual([middle.id]);
	expect(neighbours.length).toBeGreaterThan(0);
	expect(neighbours.filter((id) => id !== middle.id)).toEqual([]);
});
