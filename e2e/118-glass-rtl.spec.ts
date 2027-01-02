import { readFileSync } from "node:fs";
import { expect, test, type APIRequestContext, type Browser, type Locator, type Page } from "@playwright/test";
import { createSignedInAccount } from "./support/auto-read";
import { STORAGE_STATE } from "./support/constants";
import { apiContext, deliverInbound, suppressMailboxTour, uniqueToken, waitForStartupScreen } from "./support/helpers";
import { openMailSearch } from "./support/list-header";
import { turnScreenerOff } from "./support/screener";

// The glass shell in Arabic: rail, list, lanes, reader, composer, toasts and the shortcuts sheet mirrored, English mail
// still read in its own order, and no sideways page scrolling at any width.

test.describe.configure({ mode: "serial" });

const arabic = JSON.parse(readFileSync("src/locales/ar.json", "utf8")) as Record<string, string>;
function ar(key: string): string {
	const value = arabic[key];
	expect(value, `ar.json has no "${key}"`).toBeTruthy();
	return value!;
}

let user: Awaited<ReturnType<typeof createSignedInAccount>>;
let storageState: Awaited<ReturnType<APIRequestContext["storageState"]>>;
let addresses: string[];
let names: string[];
let token: string;
/** Far longer than a row, so it is always cut off. */
const LONG = "Opening words of a very long English subject that goes on well past the width of any list row on screen";
let long: string;

test.beforeAll(async () => {
	test.setTimeout(300_000);
	token = uniqueToken("rtl");
	long = `${token} ${LONG}`;
	const admin = await apiContext(STORAGE_STATE);
	user = await createSignedInAccount(admin, `rg${token.slice(-8)}`);
	const { domains } = (await (await admin.get("/api/domains")).json()) as { domains: { id: string }[] };
	const created = await admin.post("/api/mailboxes", {
		data: { domainId: domains[0]!.id, localPart: `second${token}`, ownerUserId: user.id },
	});
	expect(created.ok(), await created.text()).toBe(true);
	await admin.dispose();
	const { mailboxes } = (await (await user.api.get("/api/mailboxes")).json()) as {
		mailboxes: { id: string; localPart: string; hostname: string; displayName: string | null }[];
	};
	names = mailboxes.map((mailbox) => mailbox.displayName ?? mailbox.localPart);
	addresses = mailboxes.map((mailbox) => `${mailbox.localPart}@${mailbox.hostname}`);
	for (const mailbox of mailboxes) await turnScreenerOff(user.api, mailbox.id);
	for (const [index, subject] of [
		[1, `${token} second mailbox`],
		[0, `${token} snooze me`],
		[0, long],
	] as const)
		await deliverInbound(user.api, {
			from: `"Outside Sender" <sender@outside.test>`,
			to: addresses[index]!,
			subject,
		});
	storageState = await user.api.storageState();
});

test.afterAll(async () => {
	await user?.api.dispose();
});

async function openPage(browser: Browser, { width = 1440, height = 900, phone = false } = {}) {
	const context = await browser.newContext({
		storageState,
		viewport: { width, height },
		...(phone ? { isMobile: true, hasTouch: true } : {}),
	});
	// This browser's own choices only: nothing is saved to the account.
	await context.addInitScript(() => {
		localStorage.setItem("kite-layout-sync", "off");
		localStorage.setItem("kite-interface-language", "ar");
	});
	const page = await context.newPage();
	await suppressMailboxTour(page);
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	return { page, errors };
}

const row = (page: Page, subject: string) => page.locator("[data-message-row]", { hasText: subject });

async function open(page: Page, view: "list" | "lanes" = "list") {
	await page.goto(`/inbox?inbox=glass&view=${view}`);
	await expect(page.locator("html")).toHaveAttribute("dir", "rtl", { timeout: 60_000 });
	await expect(row(page, long)).toBeVisible({ timeout: 60_000 });
	// A row under the startup screen already counts as visible, and keys do nothing there.
	await waitForStartupScreen(page);
}

async function box(target: Locator) {
	const found = await target.boundingBox();
	expect(found).not.toBeNull();
	return found!;
}

const sidewaysScroll = (page: Page) =>
	page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test("the rail, the list and the reader mirror, and English mail keeps its own order", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await open(page);
	await expect(page.locator("html")).toHaveAttribute("lang", "ar");
	await expect(page.locator("html")).toHaveAttribute("data-inbox", "glass");
	await expect(page.getByRole("link", { name: ar("Skip to main content") })).toBeAttached();

	// Rail at the right, then the list, then the reader.
	const rail = await box(page.locator('[data-glass-sheet="far"]'));
	const list = await box(page.getByRole("region", { name: ar("Message list") }));
	const reader = await box(page.getByRole("region", { name: ar("Reading pane") }));
	expect(rail.x).toBeGreaterThanOrEqual(list.x + list.width);
	expect(list.x).toBeGreaterThanOrEqual(reader.x + reader.width);

	// A cut-off English subject loses its end, never its first words.
	const subject = row(page, long).locator(".glass-row-subject");
	const shown = await subject.evaluate((element) => {
		const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode()!;
		const range = document.createRange();
		range.setStart(text, 0);
		range.setEnd(text, 1);
		const first = range.getBoundingClientRect();
		const own = element.getBoundingClientRect();
		return {
			cut: element.scrollWidth > element.clientWidth,
			firstInside: first.left >= own.left - 1 && first.right <= own.right + 1,
		};
	});
	expect(shown).toEqual({ cut: true, firstInside: true });

	// The magnifier sits before the placeholder, not on it.
	const field = await openMailSearch(page);
	await expect(field).toHaveAccessibleName(ar("Search mail"));
	const typingArea = await field.evaluate((element) => {
		const own = element.getBoundingClientRect();
		const style = getComputedStyle(element);
		return { left: own.left + parseFloat(style.paddingLeft), right: own.right - parseFloat(style.paddingRight) };
	});
	const icon = await box(page.locator(".glass-search svg").first());
	expect(icon.x).toBeGreaterThanOrEqual(typingArea.right - 1);

	expect(await sidewaysScroll(page)).toBeLessThanOrEqual(0);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the lanes run from right to left, and the arrow keys with them", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await open(page, "lanes");
	const lanes = page.getByRole("group", { name: ar("Mailboxes side by side") });
	const first = lanes.getByRole("region", { name: names[0], exact: true });
	const second = lanes.getByRole("region", { name: names[1], exact: true });
	await expect(row(page, `${token} second mailbox`)).toBeVisible();
	expect((await box(first)).x).toBeGreaterThan((await box(second)).x);

	await first.getByRole("link").first().focus();
	await page.keyboard.press("ArrowLeft");
	await expect(second.getByRole("link").first()).toBeFocused();
	await page.keyboard.press("ArrowRight");
	await expect(first.getByRole("link").first()).toBeFocused();

	// The shortcuts sheet names those keys by their arrows.
	await page.keyboard.press("?");
	const help = page.locator("[data-help-dialog]");
	await expect(help).toBeVisible();
	await expect(help.getByText("←", { exact: true }).first()).toBeVisible();
	await expect(help.getByText(/ARROW/)).toHaveCount(0);
	expect(await sidewaysScroll(page)).toBeLessThanOrEqual(0);
	await page.keyboard.press("Escape");
	await expect(help).toHaveCount(0);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the reader, the composer and a toast mirror too", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await open(page);

	await page.getByRole("button", { name: ar("Compose new email") }).click();
	const composer = page.getByRole("region", { name: ar("Compose message") });
	await expect(composer).toBeVisible({ timeout: 60_000 });
	// Docked at the end side, which is the left here.
	const docked = await box(composer);
	expect(docked.x + docked.width).toBeLessThan(1440 / 2 + 100);
	expect(await sidewaysScroll(page)).toBeLessThanOrEqual(0);
	await page.goto("/inbox?inbox=glass");

	await row(page, `${token} snooze me`).getByRole("link").click();
	await expect(page.getByRole("heading", { level: 1, name: `${token} snooze me` })).toBeVisible();
	// The tools start at the reader's right edge.
	const reader = await box(page.getByRole("region", { name: ar("Reading pane") }));
	const tools = page.locator(".glass-reader-bar .reader-toolbar");
	const reply = await box(tools.getByRole("button", { name: new RegExp(`^${ar("Reply")}`) }));
	expect(reply.x + reply.width).toBeGreaterThan(reader.x + reader.width - 100);
	const snooze = tools.getByRole("button", { name: new RegExp(`^${ar("Snooze")}`) });
	expect((await box(snooze)).x).toBeLessThan(reply.x);
	await snooze.click();
	await page
		.getByRole("group", { name: ar("Snooze until") })
		.getByRole("button", { name: new RegExp(`^${ar("Tomorrow")}`) })
		.click();
	const toast = page.locator(".kite-toast").filter({ has: page.getByRole("button", { name: ar("Undo") }) });
	await expect(toast).toBeVisible();
	await expect(toast).toBeInViewport({ ratio: 1 });
	expect(await sidewaysScroll(page)).toBeLessThanOrEqual(0);
	await toast.getByRole("button", { name: ar("Undo") }).click();
	await expect(row(page, `${token} snooze me`)).toBeVisible();
	expect(errors).toEqual([]);
	await page.context().close();
});

test("nothing scrolls the page sideways on a tablet, a phone or at 200% zoom", async ({ browser }) => {
	test.setTimeout(150_000);
	for (const size of [
		{ width: 1024, height: 768 },
		{ width: 800, height: 900 },
		{ width: 390, height: 844, phone: true },
		{ width: 640, height: 400 },
	]) {
		const { page, errors } = await openPage(browser, size);
		for (const view of ["list", "lanes"] as const) {
			await open(page, view);
			expect(await sidewaysScroll(page), `${view} at ${size.width}`).toBeLessThanOrEqual(0);
		}
		await row(page, long).getByRole("link").click();
		await expect(page.getByRole("heading", { level: 1, name: long })).toBeVisible();
		expect(await sidewaysScroll(page), `reader at ${size.width}`).toBeLessThanOrEqual(0);
		expect(errors).toEqual([]);
		await page.context().close();
	}
});
