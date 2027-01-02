import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { createSignedInAccount } from "./support/auto-read";
import { STORAGE_STATE } from "./support/constants";
import { apiContext, deliverInbound, suppressMailboxTour, uniqueToken, openMessage } from "./support/helpers";
import { setScreener } from "./support/screener";

// The glass design's reader: the clear and frosted pane, previous and next, Escape, the notices and their actions,
// the scroll position, drafts, and the phone's bottom bar. The sheet's state is asserted by its attribute, not pixels.

test.describe.configure({ mode: "serial" });

let user: Awaited<ReturnType<typeof createSignedInAccount>>;
let storageState: Awaited<ReturnType<APIRequestContext["storageState"]>>;
let address: string;
let token: string;
let server: Server;
let origin: string;
let unsubscribed = 0;

const subject = (name: string) => `${token} ${name}`;
const ids = new Map<string, string>();

async function deliver(
	name: string,
	mail: { from?: string; text?: string; messageId?: string; headers?: Record<string, string> } = {},
) {
	const stored = await deliverInbound(user.api, {
		from: mail.from ?? `"Reader Sender" <reader@outside.test>`,
		to: address,
		subject: subject(name),
		text: mail.text ?? `Body of ${name}.`,
		messageId: mail.messageId,
		headers: mail.headers,
	});
	ids.set(name, stored.id);
}

const longBody = (name: string) => Array.from({ length: 40 }, (_, line) => `Line ${line} of ${name}.`).join("\n\n");

test.beforeAll(async () => {
	test.setTimeout(300_000);
	token = uniqueToken("glassreader");
	server = createServer((request, response) => {
		request.resume();
		request.on("end", () => {
			unsubscribed += 1;
			response.end("ok");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

	const admin = await apiContext(STORAGE_STATE);
	user = await createSignedInAccount(admin, `gr${token.slice(-8)}`);
	await admin.dispose();
	const { mailboxes } = (await (await user.api.get("/api/mailboxes")).json()) as {
		mailboxes: { id: string; localPart: string; hostname: string }[];
	};
	const mailbox = mailboxes.find((item) => item.id === user.mailboxId)!;
	address = `${mailbox.localPart}@${mailbox.hostname}`;

	const domain = `${token}.invalid`;
	await deliver("snoozed");
	await deliver("phishing", {
		from: `Billing <billing@${domain}>`,
		headers: {
			"Authentication-Results": `mx.cloudflare.net; spf=fail smtp.mailfrom=bounce@${domain}; dkim=fail header.d=${domain}; dmarc=fail header.from=${domain} policy.dmarc=none`,
		},
	});
	await deliver("list", {
		from: `Weekly News <news@${domain}>`,
		headers: {
			"List-Id": `Weekly News <news.${domain}>`,
			"List-Unsubscribe": `<${origin}/leave>`,
			"List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
			"DKIM-Signature": `v=1; a=rsa-sha256; d=${domain}; s=s1; h=From:To:Subject:List-Unsubscribe:List-Unsubscribe-Post; bh=x; b=y`,
			"Authentication-Results": `mx.cloudflare.net; dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}`,
		},
	});
	// A conversation of three long messages, newest last: opening its row opens the newest.
	const first = `<first-${token}@outside.test>`;
	await deliver("thread", { text: longBody("first"), messageId: first });
	for (const part of ["second", "third"]) {
		const stored = await deliverInbound(user.api, {
			from: `"Reader Sender" <reader@outside.test>`,
			to: address,
			subject: `Re: ${subject("thread")}`,
			text: longBody(part),
			inReplyTo: first,
		});
		ids.set(part, stored.id);
	}
	await deliver("newest");
	const snoozedUntil = new Date(Date.now() + 86_400_000).toISOString();
	const snoozed = await user.api.post(`/api/messages/${ids.get("snoozed")}/snooze`, { data: { snoozedUntil } });
	expect(snoozed.ok(), await snoozed.text()).toBe(true);
	storageState = await user.api.storageState();
});

test.afterAll(async () => {
	await user?.api.dispose();
	await new Promise((resolve) => server.close(resolve));
});

async function openPage(
	browser: Browser,
	{ width = 1440, height = 900, phone = false } = {},
): Promise<{ page: Page; errors: string[] }> {
	const context = await browser.newContext({
		storageState,
		viewport: { width, height },
		...(phone ? { isMobile: true, hasTouch: true } : {}),
	});
	// The account's choice wins over the browser's, so both are set.
	const saved = await user.api.patch("/api/settings/layout", { data: { layout: { inboxDesign: "glass" } } });
	expect(saved.ok(), await saved.text()).toBe(true);
	await context.addInitScript(() => localStorage.setItem("kite-inbox-design", "glass"));
	const page = await context.newPage();
	await suppressMailboxTour(page);
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => {
		if (message.type() === "error") errors.push(message.text());
	});
	return { page, errors };
}

const list = (page: Page) => page.getByRole("list", { name: "Inbox", exact: true });
const rowFor = (page: Page, name: string) =>
	list(page)
		.locator("[data-message-row]")
		.filter({ has: page.getByText(subject(name), { exact: true }) });
const sheet = (page: Page) => page.locator("[data-glass-reader]");
const reader = (page: Page) => page.locator("[data-reader-scroll]");
const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name: new RegExp(subject(name)) });
const openId = (name: string) => new RegExp(`/inbox/${ids.get(name)}$`);

test("the pane is clear with nothing open, frosted with a message, and Escape clears it again", async ({ browser }) => {
	test.setTimeout(120_000);
	const { page, errors } = await openPage(browser);
	await page.goto("/inbox");
	await expect(sheet(page)).toHaveAttribute("data-glass-sheet", "clear", { timeout: 60_000 });
	await expect(page.getByTestId("reading-pane-empty").getByRole("heading", { name: "No message open" })).toBeVisible();

	await openMessage(page, subject("newest"));
	await expect(heading(page, "newest")).toBeVisible();
	await expect(sheet(page)).toHaveAttribute("data-glass-sheet", "near");
	// The mailbox by its name, with its address in the title.
	await expect(page.getByTestId("reader-mailbox")).toHaveAttribute("title", address);
	// One line says who, to whom and when; the arrow after it opens the addresses and the complete date.
	await expect(page.locator("[data-head-row]")).toHaveCount(0);
	const details = page.getByRole("button", { name: /^to / });
	await expect(details).toHaveAttribute("aria-expanded", "false");
	await details.click();
	await expect(details).toHaveAttribute("aria-expanded", "true");
	await expect(page.locator("[data-head-row] dt")).toHaveText(["From", "To", "Date"]);
	await expect(page.locator('[data-head-row="from"]')).toContainText("reader@outside.test");
	await expect(page.locator('[data-head-row="to"]')).toContainText(address);
	await details.click();
	await expect(page.locator("[data-head-row]")).toHaveCount(0);
	// The toolbar holds its four words, then More actions; marking is in that menu.
	const bar = page.locator(".glass-reader-bar");
	for (const name of [/^Reply/, /^Archive/, /^(Delete|Move to trash)/, /^Snooze/, /^More actions$/])
		await expect(bar.getByRole("button", { name }).first()).toBeVisible();
	await expect(bar.getByRole("button", { name: /^Mark as|Summarize|Kite AI/ })).toHaveCount(0);
	// One Reply on the page, in the toolbar.
	await expect(page.getByRole("button", { name: /^Reply/ })).toHaveCount(1);

	// Previous and next step along the list.
	await expect(page.getByRole("button", { name: "Newer email" })).toBeDisabled();
	await page.getByRole("button", { name: "Older email" }).click();
	await expect(page).not.toHaveURL(openId("newest"));
	await page.getByRole("button", { name: "Newer email" }).click();
	await expect(page).toHaveURL(openId("newest"));

	// Escape closes a menu first, and only then the message.
	await page.getByRole("button", { name: "More actions", exact: true }).click();
	await page.keyboard.press("Escape");
	await expect(page.getByRole("button", { name: "Show original" })).toHaveCount(0);
	await expect(page).toHaveURL(openId("newest"));
	// Escape in an inline reply folds the reply away and leaves the message open.
	await bar.getByRole("button", { name: /^Reply/ }).click();
	const reply = page.getByRole("main").getByRole("region", { name: "Compose message" });
	await reply.getByRole("textbox", { name: "Message body" }).click();
	await page.keyboard.press("Escape");
	await expect(reply).toHaveCount(0);
	await expect(page).toHaveURL(openId("newest"));
	// The menu hands focus back to its button, whose tooltip would take the next Escape for itself.
	await page.mouse.move(5, 5);
	await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
	await expect(page.getByRole("tooltip")).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(page).toHaveURL(/\/inbox$/);
	await expect(sheet(page)).toHaveAttribute("data-glass-sheet", "clear");

	// The opened row is read in the list's own copy too, so the selection offers the opposite.
	await rowFor(page, "newest").getByRole("checkbox").click();
	const bulk = page.getByTestId("bulk-toolbar");
	await expect(bulk.getByRole("button", { name: "Mark as unread", exact: true })).toBeVisible();
	await expect(bulk.getByRole("button", { name: "Mark as read", exact: true })).toHaveCount(0);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("starring, marking and expanding an earlier message keep the reader where it was", async ({ browser }) => {
	const { page, errors } = await openPage(browser, { height: 700 });
	await page.goto(`/inbox/${ids.get("third")}`);
	const folded = page.locator('article.glass-msg[data-expanded="false"]');
	await expect(folded).toHaveCount(2, { timeout: 60_000 });
	// Folded to one line each.
	expect((await folded.first().boundingBox())!.height).toBeLessThanOrEqual(60);

	const scrollTop = () => reader(page).evaluate((element) => element.scrollTop);
	await expect
		.poll(() => reader(page).evaluate((element) => element.scrollHeight - element.clientHeight))
		.toBeGreaterThan(600);
	await reader(page).evaluate((element) => element.scrollTo({ top: 300 }));
	await expect.poll(scrollTop).toBe(300);

	const more = page.locator(".glass-reader-bar").getByRole("button", { name: "More actions" });
	await more.click();
	await page
		.getByRole("dialog", { name: "More actions" })
		.getByRole("button", { name: /^Mark as (un)?read$/ })
		.click();
	await expect(more).toBeEnabled();
	await reader(page)
		.locator("article[data-message-id]")
		.last()
		.getByRole("button", { name: "Star", exact: true })
		.dispatchEvent("click");
	await expect(reader(page).getByRole("button", { name: "Remove star", exact: true }).first()).toBeAttached();
	expect(await scrollTop()).toBe(300);
	// The earlier messages are above the open one: unfolding the first, out of sight now, moves nothing on screen.
	const openMessage = reader(page).locator("article[data-message-id]").last();
	const place = async () => Math.round((await openMessage.boundingBox())!.y);
	const before = await place();
	await folded.first().getByRole("button").first().dispatchEvent("click");
	await expect(folded).toHaveCount(1);
	await expect(reader(page).locator("article[data-message-id]").first()).toHaveAttribute("data-expanded", "true");
	await expect.poll(place).toBe(before);
	// One that is on screen opens downwards from its own line.
	await folded.scrollIntoViewIfNeeded();
	const second = reader(page).locator("article[data-message-id]").nth(1);
	const top = Math.round((await second.boundingBox())!.y);
	await folded.getByRole("button").first().click();
	await expect(folded).toHaveCount(0);
	await expect.poll(async () => Math.round((await second.boundingBox())!.y)).toBe(top);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the warning, the mailing list and the snoozed notices say their piece and their actions work", async ({
	browser,
}) => {
	test.setTimeout(120_000);
	const { page, errors } = await openPage(browser);
	await page.goto(`/inbox/${ids.get("phishing")}`);
	const warning = page.locator('[data-sender-auth-warning][data-glass-notice="warn"]');
	await expect(warning).toContainText("This sender couldn't be fully verified", { timeout: 60_000 });
	await expect(warning.locator("li").first()).toContainText("DMARC");

	await page.goto(`/inbox/${ids.get("list")}`);
	const mailingList = page.getByRole("region", { name: "Mailing list" });
	await expect(mailingList).toContainText("Weekly News");
	await mailingList.getByRole("button", { name: "Unsubscribe" }).click();
	await page.getByRole("alertdialog").getByRole("button", { name: "Unsubscribe" }).click();
	await expect(mailingList).toContainText("You're unsubscribed.");
	expect(unsubscribed).toBe(1);

	await page.goto(`/snoozed/${ids.get("snoozed")}`);
	const snoozed = page.getByRole("region", { name: "Snoozed" }).filter({ hasText: "Returns to the Inbox" });
	await snoozed.getByRole("button", { name: "Move to Inbox now" }).click();
	await expect(snoozed).toHaveCount(0);
	await page.goto("/inbox");
	await expect(rowFor(page, "snoozed")).toBeVisible();
	expect(errors).toEqual([]);
	await page.context().close();
});

test("a new sender is approved or denied from the reader", async ({ browser }) => {
	test.setTimeout(120_000);
	await setScreener(user.api, user.mailboxId, { enabled: true, mode: "inbox" });
	await deliver("approve", { from: `"Pat" <pat-${token}@outside.test>` });
	await deliver("deny", { from: `"Mallory" <mallory-${token}@outside.test>` });
	const { page, errors } = await openPage(browser);
	const notice = page.getByRole("region", { name: "New sender" });

	await page.goto(`/inbox/${ids.get("approve")}`);
	await expect(notice).toContainText(`pat-${token}@outside.test`, { timeout: 60_000 });
	await notice.getByRole("button", { name: "Approve" }).click();
	await expect(notice).toHaveCount(0);

	await page.goto(`/inbox/${ids.get("deny")}`);
	await notice.getByRole("button", { name: "Deny" }).click();
	await page.getByRole("alertdialog").getByRole("button", { name: "Deny" }).click();
	await expect(notice).toHaveCount(0);
	await expect
		.poll(async () => {
			const response = await user.api.get(`/api/messages/${ids.get("deny")}`);
			return ((await response.json()) as { message?: { status: string } }).message?.status;
		})
		.not.toBe("received");
	await setScreener(user.api, user.mailboxId, { enabled: false });
	expect(errors).toEqual([]);
	await page.context().close();
});

async function createDraft(name: string) {
	const created = await user.api.post("/api/drafts", {
		data: {
			mailboxId: user.mailboxId,
			from: address,
			to: "someone@outside.test",
			subject: subject(name),
			html: "<p>Not finished.</p>",
		},
	});
	expect(created.ok(), await created.text()).toBe(true);
	return ((await created.json()) as { draft: { id: string } }).draft.id;
}

test("a draft is continued from its notice or with r, never answered", async ({ browser }) => {
	const draftId = await createDraft("draft");
	const { page, errors } = await openPage(browser);
	await page.goto(`/inbox/${draftId}`);
	const notice = page.getByRole("region", { name: "Draft" });
	await expect(notice).toContainText("Not sent yet.", { timeout: 60_000 });
	await expect(page.getByRole("button", { name: /^Reply/ })).toHaveCount(0);
	// Nor has it a read mark, in More actions as in the command palette.
	await page.getByRole("button", { name: "More actions" }).click();
	const menu = page.getByRole("dialog", { name: "More actions" });
	await expect(menu.getByRole("button", { name: "All commands" })).toBeVisible();
	await expect(menu.getByRole("button", { name: /^Mark as (un)?read$/ })).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(menu).toHaveCount(0);

	// The notice can paint a moment before the reader's keys are bound.
	await expect(async () => {
		await page.keyboard.press("r");
		await expect(page.getByLabel("Subject")).toHaveValue(subject("draft"), { timeout: 3_000 });
	}).toPass({ timeout: 30_000 });
	expect(errors).toEqual([]);
	await page.context().close();
});

test("on a phone the actions are a bar at the bottom, and discarding the open draft returns to the list", async ({
	browser,
}) => {
	test.setTimeout(120_000);
	const draftId = await createDraft("phone draft");
	const { page, errors } = await openPage(browser, { width: 390, height: 844, phone: true });
	await page.goto(`/inbox/${ids.get("newest")}`);
	const bar = page.locator(".glass-reader-bottom");
	await expect(bar).toBeVisible({ timeout: 60_000 });
	for (const name of [/^Reply/, /^Archive/, /^Snooze/, /^(Delete|Move to trash)/, /^More actions$/]) {
		const button = bar.getByRole("button", { name }).first();
		const box = (await button.boundingBox())!;
		expect(box.width).toBeGreaterThanOrEqual(44);
		expect(box.height).toBeGreaterThanOrEqual(44);
		expect(box.y).toBeGreaterThan(844 - 90);
	}
	await expect(page.locator(".glass-reader-bar .reader-toolbar")).toHaveCount(0);
	// At the narrowest phone a folded message is still one line: who, the start of the text, and its time at the end.
	await page.setViewportSize({ width: 320, height: 700 });
	await page.goto(`/inbox/${ids.get("third")}`);
	const folded = page.locator('article.glass-msg[data-expanded="false"]').first();
	await expect(folded).toBeVisible({ timeout: 60_000 });
	const line = (await folded.locator(".glass-msg-toggle").boundingBox())!;
	expect(line.height).toBeLessThanOrEqual(60);
	expect(line.height).toBeGreaterThanOrEqual(44);
	const parts = await folded
		.locator(".glass-msg-from, .glass-msg-snip, .glass-msg-time")
		.evaluateAll((elements) =>
			elements.map((element) => element.getBoundingClientRect()).map((b) => [b.left, b.right]),
		);
	expect(parts).toHaveLength(3);
	for (const [index, [left]] of parts.entries())
		if (index > 0) expect(left).toBeGreaterThanOrEqual(parts[index - 1]![1]!);
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto(`/inbox/${ids.get("newest")}`);
	await expect(bar).toBeVisible({ timeout: 60_000 });

	// In one column the reader lies on the page's glass, without the classic fill over it.
	await expect(page.locator('[data-glass-reader="single"]')).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

	await page.goto(`/inbox/${draftId}`);
	await page.getByRole("button", { name: "Continue writing" }).click();
	await expect(page.getByLabel("Subject")).toHaveValue(subject("phone draft"));
	await page.getByRole("button", { name: "Delete draft" }).click();
	await expect(page).toHaveURL(/\/inbox$/);
	await expect(list(page)).toBeVisible();
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the For you card stays inside the empty reader, whatever its subjects", async ({ browser }) => {
	test.setTimeout(180_000);
	const long = "The property has a response to your inquiry about the executive suite ".repeat(3);
	const suggestions = [1, 2, 3, 4].map((n) => ({
		id: `overflow-${n}`,
		mailboxId: user.mailboxId,
		messageId: `overflow-message-${n}`,
		kind: "summary",
		title: long,
		createdAt: new Date().toISOString(),
		message: { subject: long, from: `"${long}" <sender@outside.test>` },
		messageRef: { kind: "mail:message", id: `overflow-message-${n}` },
		messageTarget: { href: null, label: long },
	}));
	// Under 1024px only a touch screen keeps the reader beside the list, so 800px is a tablet.
	for (const { width, theme, direction } of [1440, 1024, 800].flatMap((width) => [
		{ width, theme: "light", direction: "ltr" },
		{ width, theme: "dark", direction: "rtl" },
	])) {
		const { page } = await openPage(browser, { width, phone: width < 1024 });
		await page.addInitScript(
			(variant) => {
				localStorage.setItem("kite-theme", variant.theme);
				localStorage.setItem("kite-interface-direction", variant.direction);
				localStorage.setItem("kite-layout-sync", "off");
			},
			{ theme, direction },
		);
		await page.route("**/api/agent/suggestions?*", (route) =>
			route.fulfill({
				json: {
					suggestions,
					total: 135,
					kindTotals: { summary: 135 },
					mailboxes: [{ id: user.mailboxId, address, autonomy: "suggest" }],
				},
			}),
		);
		await page.route("**/api/agent/availability", (route) => route.fulfill({ json: { enabled: true } }));
		await page.goto("/inbox");
		const sheet = page.locator('[data-glass-reader="split"]');
		const card = page.getByTestId("reading-pane-empty").getByTestId("command-center-for-you");
		const inside = () =>
			expect(async () => {
				const outer = (await sheet.boundingBox())!;
				const box = (await card.boundingBox())!;
				expect(box.x - outer.x).toBeGreaterThanOrEqual(15);
				expect(outer.x + outer.width - (box.x + box.width)).toBeGreaterThanOrEqual(15);
				// Nothing in it runs past its own edge either: long subjects end in an ellipsis.
				expect(await card.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
			}).toPass();
		await expect(card.locator("[data-for-you-card-entry]")).toHaveCount(4, { timeout: 60_000 });
		await inside();
		// With Kite AI beside it the reader is narrower still.
		const toggle = page.getByRole("button", { name: /^(Open|Close) email assistant$/ });
		if (await toggle.isVisible()) {
			await toggle.click();
			await expect(page.getByRole("region", { name: "Email assistant" })).toBeVisible();
			if (await card.isVisible()) {
				await inside();
				// However narrow, the title keeps its words.
				const title = card.getByRole("heading", { name: "For you" });
				expect(await title.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
			}
		}
		await page.context().close();
	}
});
