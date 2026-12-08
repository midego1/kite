import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { createSignedInAccount } from "./support/auto-read";
import { STORAGE_STATE } from "./support/constants";
import { apiContext, deliverInbound, openMessage, suppressMailboxTour, uniqueToken } from "./support/helpers";

// The glass reader's "3 of 20": the open message's place in the order Newer and Older walk (unread first, newest
// first, then read). It is a request of its own (`count=1`) that nothing waits for, and the classic design never
// makes it.

test.describe.configure({ mode: "serial" });

let user: Awaited<ReturnType<typeof createSignedInAccount>>;
let storageState: Awaited<ReturnType<APIRequestContext["storageState"]>>;
let token: string;
const ids = new Map<string, string>();
const subject = (name: string) => `${token} ${name}`;

test.beforeAll(async () => {
	test.setTimeout(300_000);
	token = uniqueToken("position");
	const admin = await apiContext(STORAGE_STATE);
	user = await createSignedInAccount(admin, `rp${token.slice(-8)}`);
	await admin.dispose();
	const { mailboxes } = (await (await user.api.get("/api/mailboxes")).json()) as {
		mailboxes: { id: string; localPart: string; hostname: string }[];
	};
	const mailbox = mailboxes.find((item) => item.id === user.mailboxId)!;
	for (const name of ["oldest", "read", "middle", "newest"]) {
		// A second apart: mail of the same second is ordered by its random id.
		if (ids.size) await new Promise((resolve) => setTimeout(resolve, 1_100));
		const stored = await deliverInbound(user.api, {
			from: `"Counter Sender" <counter@outside.test>`,
			to: `${mailbox.localPart}@${mailbox.hostname}`,
			subject: subject(name),
			text: `Body of ${name}.`,
		});
		ids.set(name, stored.id);
	}
	storageState = await user.api.storageState();
});

test.afterAll(async () => {
	await user?.api.dispose();
});

/** A signed-in page in the given design, with every message but "read" unread again, and its neighbour requests. */
async function openPage(
	browser: Browser,
	design: "glass" | "classic",
	{ width = 1440, height = 900, phone = false } = {},
) {
	for (const [action, names] of [
		["unread", ["oldest", "middle", "newest"]],
		["read", ["read"]],
	] as const) {
		const marked = await user.api.post("/api/messages/bulk", {
			data: { action, messageIds: names.map((name) => ids.get(name)) },
		});
		expect(marked.ok(), await marked.text()).toBe(true);
	}
	// The account's choice wins over the browser's, so both are set.
	const saved = await user.api.patch("/api/settings/layout", { data: { layout: { inboxDesign: design } } });
	expect(saved.ok(), await saved.text()).toBe(true);
	const context = await browser.newContext({
		storageState,
		viewport: { width, height },
		...(phone ? { isMobile: true, hasTouch: true } : {}),
	});
	await context.addInitScript((value) => localStorage.setItem("kite-inbox-design", value), design);
	const page = await context.newPage();
	await suppressMailboxTour(page);
	const requests: URL[] = [];
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (url.pathname === "/api/messages/navigation") requests.push(url);
	});
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => {
		if (message.type() === "error") errors.push(message.text());
	});
	return { page, context, requests, errors };
}

const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name: subject(name) });
const counter = (page: Page) => page.getByTestId("reader-position");
const newer = (page: Page) => page.getByRole("button", { name: "Newer email" });
const older = (page: Page) => page.getByRole("button", { name: "Older email" });

/** The number on screen and what a screen reader hears. */
async function expectPlace(page: Page, position: number) {
	await expect(counter(page).locator("[aria-hidden]")).toHaveText(`${position} of 4`);
	await expect(counter(page).locator(".sr-only")).toHaveText(`Email ${position} of 4`);
}

test("the counter follows Older and Newer, and nothing waits for it or moves when it arrives", async ({ browser }) => {
	test.setTimeout(120_000);
	const { page, context, requests, errors } = await openPage(browser, "glass");
	// The first count is held back until the message and its neighbours are on screen.
	let release = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	await page.route("**/api/messages/navigation?*count=1*", async (route) => {
		await held;
		await route.continue();
	});
	await page.goto("/inbox");
	await openMessage(page, subject("newest"));
	await expect(heading(page, "newest")).toBeVisible();
	await expect(older(page)).toBeEnabled();
	await expect.poll(() => requests.some((url) => url.searchParams.has("count"))).toBe(true);
	await expect(counter(page)).toBeEmpty();
	const before = await older(page).boundingBox();
	const toolbar = page.locator(".glass-reader-bar .reader-toolbar");
	const toolsBefore = await toolbar.boundingBox();
	release();
	await expectPlace(page, 1);
	await expect(counter(page)).toBeVisible();
	expect(await older(page).boundingBox()).toEqual(before);
	expect(await toolbar.boundingBox()).toEqual(toolsBefore);

	// Unread first, newest first, then the read one.
	for (const [name, position] of [
		["middle", 2],
		["oldest", 3],
		["read", 4],
	] as const) {
		await older(page).click();
		await expect(heading(page, name)).toBeVisible();
		await expectPlace(page, position);
	}
	await expect(older(page)).toBeDisabled();
	await newer(page).click();
	await expect(heading(page, "oldest")).toBeVisible();
	await expectPlace(page, 3);

	// The neighbours are asked for without the count, and each count counts the open message as they did.
	expect(requests.filter((url) => !url.searchParams.has("count")).length).toBeGreaterThan(0);
	const counts = requests.filter((url) => url.searchParams.get("count") === "1");
	expect(counts.length).toBeGreaterThanOrEqual(5);
	const first = requests.findIndex((url) => url.searchParams.has("count"));
	expect(requests.slice(0, first).some((url) => !url.searchParams.has("count"))).toBe(true);
	expect(errors).toEqual([]);
	await context.close();
});

test("stepping quickly through mail asks for no count until a message stays open", async ({ browser }) => {
	test.setTimeout(120_000);
	const { page, context, requests, errors } = await openPage(browser, "glass");
	const counted = () =>
		requests.filter((url) => url.searchParams.has("count")).map((url) => url.searchParams.get("messageId"));
	await page.goto("/inbox");
	await openMessage(page, subject("newest"));
	await expectPlace(page, 1);
	const earlier = counted().length;

	// Driven from inside the page, so each step comes within a frame of its message being ready, well inside the wait.
	await page.evaluate(
		async ([read, oldest, middle]) => {
			const button = (name: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${name} email"]`);
			const ready = async (title: string, name: string) => {
				const shown = () =>
					[...document.querySelectorAll("h1")].some((heading) => heading.textContent?.trim() === title) &&
					button(name)?.disabled === false;
				while (!shown()) await new Promise(requestAnimationFrame);
				return button(name)!;
			};
			// Three presses of j at once: the reader queues them and takes one per message.
			for (let press = 0; press < 3; press++) {
				document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
			}
			(await ready(read, "Newer")).click();
			(await ready(oldest, "Newer")).click();
			await ready(middle, "Newer");
		},
		[subject("read"), subject("oldest"), subject("middle")],
	);

	// Only the message the reader stayed on is counted, once.
	await expectPlace(page, 2);
	expect(counted().slice(earlier)).toEqual([ids.get("middle")]);
	expect(errors).toEqual([]);
	await context.close();
});

test("the counter is beside previous and next on a phone too", async ({ browser }) => {
	test.setTimeout(120_000);
	const { page, context, errors } = await openPage(browser, "glass", { width: 390, height: 844, phone: true });
	await page.goto("/inbox");
	await openMessage(page, subject("newest"));
	await expectPlace(page, 1);
	await expect(counter(page)).toBeInViewport();
	expect((await counter(page).boundingBox())!.width).toBeGreaterThan(40);
	await older(page).click();
	await expectPlace(page, 2);
	// Everything in the top bar is still on screen.
	expect((await older(page).boundingBox())!.x).toBeLessThan(390);
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
	expect(errors).toEqual([]);
	await context.close();
});

test("the classic design asks for no count and shows none", async ({ browser }) => {
	test.setTimeout(120_000);
	const { page, context, requests, errors } = await openPage(browser, "classic");
	await page.goto("/inbox");
	await openMessage(page, subject("newest"));
	await expect(heading(page, "newest")).toBeVisible();
	await older(page).click();
	await expect(heading(page, "middle")).toBeVisible();
	await expect(older(page)).toBeEnabled();
	// The glass reader asks 600 ms after a message's neighbours are in; the classic one never does.
	await expect(
		page.waitForRequest((request) => request.url().includes("count=1"), { timeout: 2_000 }),
	).rejects.toThrow();
	expect(requests.length).toBeGreaterThan(0);
	expect(requests.filter((url) => url.searchParams.has("count"))).toEqual([]);
	await expect(counter(page)).toHaveCount(0);
	expect(errors).toEqual([]);
	await context.close();
});
