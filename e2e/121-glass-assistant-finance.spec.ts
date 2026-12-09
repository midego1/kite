import { expect, test, type APIRequestContext, type Browser, type Locator, type Page } from "@playwright/test";
import { useFakeProvider } from "./support/agent";
import { openAssistant } from "./support/assistant";
import { beginAutoReadSnapshot, okJson, restoreAutoReadSnapshot, selectMailbox } from "./support/auto-read";
import { askAssistant } from "./support/chat";
import { BASE_URL, STORAGE_STATE } from "./support/constants";
import { expectNightText } from "./support/contrast";
import { startFakeModel } from "./support/fake-model";
import type { FakeModel } from "./support/fake-model-types";
import { isoDay } from "./support/finance";
import { deliverPhishing, deliverReply, suggestAccount, type ForYouAccount } from "./support/for-you";
import { apiContext, suppressMailboxTour } from "./support/helpers";
import { createMcpKey, mcpCall } from "./support/mcp";

// The glass design on For you, the command center, the reader's suggestion card, the assistant panel and Money Watch,
// and none of it in the classic design. What these screens do is covered by their own specs, in the classic design.

test.describe.configure({ mode: "serial" });

let admin: APIRequestContext;
let fake: FakeModel;
let restoreProvider: (() => Promise<void>) | undefined;
let account: ForYouAccount;
let replySubject: string;
let phishingSubject: string;
let replyId: string;

test.beforeAll(async () => {
	test.setTimeout(300_000);
	admin = await apiContext(STORAGE_STATE);
	fake = await startFakeModel();
	await beginAutoReadSnapshot(admin);
	restoreProvider = await useFakeProvider(admin, fake);
	account = await suggestAccount(admin, "gaf");
	const reply = await deliverReply(account, account.mailboxId, account.address, "Customer <customer@outside.test>");
	const phishing = await deliverPhishing(account, account.mailboxId, account.address);
	[replyId, replySubject, phishingSubject] = [reply.id, reply.subject!, phishing.subject!];
	await okJson(
		await account.api.post("/api/finance/subscriptions", {
			data: {
				vendor: "Skyline Hosting",
				amountMinor: 1799,
				currency: "EUR",
				cycle: "monthly",
				nextRenewalOn: isoDay(12),
				reminderDays: 3,
				calendarReminder: false,
				mailboxId: account.mailboxId,
			},
		}),
	);
});

test.afterAll(async () => {
	await restoreProvider?.();
	await restoreAutoReadSnapshot();
	await account?.api.dispose();
	await admin?.dispose();
	await fake?.close();
});

async function openPage(
	browser: Browser,
	{
		width = 1440,
		height = 900,
		design = "glass" as "glass" | "classic",
		assistant = "floating" as "floating" | "sidebar",
	} = {},
): Promise<{ page: Page; errors: string[] }> {
	// The account's choice wins over the browser's, so both are set.
	await okJson(await account.api.patch("/api/settings/layout", { data: { layout: { inboxDesign: design } } }));
	const context = await browser.newContext({
		baseURL: BASE_URL,
		storageState: await account.api.storageState(),
		viewport: { width, height },
	});
	await context.addInitScript(
		([value, layout]) => {
			localStorage.setItem("kite-inbox-design", value!);
			localStorage.setItem("kite-assistant-layout", layout!);
		},
		[design, assistant],
	);
	const page = await context.newPage();
	await suppressMailboxTour(page);
	await selectMailbox(page, account.mailboxId);
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	page.on("console", (message) => {
		// A mailbox without a picture answers 404 for it, which the browser reports as an error.
		if (message.type() === "error" && !message.location().url.includes("/avatar")) errors.push(message.text());
	});
	return { page, errors };
}

/** A computed style of the element, or of its pseudo-element. */
const style = (locator: Locator, property: string, pseudo?: string) =>
	locator.evaluate(
		(element, [name, part]) => getComputedStyle(element, part || null).getPropertyValue(name!),
		[property, pseudo ?? ""],
	);

/** The value a custom property has on an element, to tell an area's remap from the classic palette. */
const token = (locator: Locator, name: string) => style(locator, name);

const entry = (page: Page, subject: string) => page.locator("[data-for-you-entry]", { hasText: subject });

test("For you lists its suggestions in glass, with the preview as a floating surface", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await page.goto("/for-you");
	await expect(page.locator("html")).toHaveAttribute("data-design", "glass");
	await expect(entry(page, replySubject)).toBeVisible({ timeout: 60_000 });
	const area = page.locator('main [data-area="assistant"] .ui-card').first();
	await expect(area).toBeVisible();
	expect(await token(area, "--area-accent")).toContain("color-mix");

	await entry(page, phishingSubject).getByRole("link").first().hover();
	const popover = page.locator("[data-suggestion-preview-popover]");
	await expect(popover.getByRole("button", { name: "Report phishing" })).toBeVisible();
	await expect(popover).toHaveClass(/ui-menu/);
	expect(await style(popover, "border-top-left-radius")).toBe("14px");
	await page.keyboard.press("Escape");

	await page.goto("/kite-activity");
	await expect(page.locator('main [data-area="assistant"]')).toHaveCount(1);
	await expect(page.locator('[data-glass-sheet="middle"]:has(main [data-area="assistant"])')).toHaveCount(1);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the command center and the reader's suggestion card are drawn in glass", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await page.goto("/inbox");
	const card = page.getByTestId("command-center-for-you");
	await expect(card.locator("[data-for-you-card-entry]")).toHaveCount(2, { timeout: 60_000 });
	await expect(card).toHaveAttribute("data-area", "assistant");

	// The Screener's reading pane shows the whole command center.
	await page.goto("/screener");
	const center = page.locator("[data-command-center]");
	await expect(center).toBeVisible({ timeout: 60_000 });
	const actions = center.getByRole("region", { name: "Quick actions" });
	await expect(actions).toHaveClass(/cc-card/);
	expect(await style(actions, "border-top-left-radius")).toBe("14px");
	await expect(actions.locator(".cc-tile").first()).toHaveCSS("border-top-left-radius", "10px");
	await expect(actions).toHaveAttribute("data-area", "assistant");
	// A module's card sits among them in the same shape, outside the assistant's palette.
	for (const id of ["command-center-today", "command-center-renewals"]) {
		const card = center.getByTestId(id);
		await expect(card).toBeVisible({ timeout: 60_000 });
		await expect(card).toHaveCSS("border-top-left-radius", "14px");
		expect(await card.evaluate((element) => element.closest("[data-area]"))).toBeNull();
		expect(await token(card, "--area-accent")).toBe("");
	}

	await page.goto(`/inbox/${replyId}`);
	const suggestion = page.locator("[data-suggestion-card]");
	await expect(suggestion.getByRole("button", { name: "Review draft" })).toBeVisible({ timeout: 60_000 });
	await expect(suggestion).toHaveAttribute("data-area", "assistant");
	expect(await style(suggestion, "border-top-left-radius")).toBe("14px");
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the assistant panel is a sheet of glass that chats and shows its settings", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await page.goto("/inbox");
	const panel = await openAssistant(page);
	await expect(panel).toHaveAttribute("data-glass-sheet", "float");
	await expect(panel).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
	await expect(panel.getByRole("textbox", { name: "Message Kite AI" })).toBeEnabled();
	await expect(page.getByRole("button", { name: "Minimize Kite AI" })).toHaveClass(/ui-btn-primary/);

	fake.scriptChat({ content: "Your inbox has two suggestions waiting." });
	await askAssistant(page, "What is waiting for me?");
	await expect(panel.getByText("Your inbox has two suggestions waiting.")).toBeVisible();
	await expect(panel.locator(".agent-bubble-own")).toContainText("What is waiting for me?");

	await panel.getByRole("button", { name: "Assistant settings" }).click();
	await expect(panel.getByRole("button", { name: "Back to assistant" })).toBeVisible();
	await panel.getByRole("button", { name: "Close assistant" }).click();
	await expect(panel).toBeHidden();
	expect(errors).toEqual([]);
	await page.context().close();
});

test("docked beside the page, as it is by default, the assistant is a sheet like the others", async ({ browser }) => {
	const { page, errors } = await openPage(browser, { assistant: "sidebar" });
	await page.goto("/inbox");
	const panel = await openAssistant(page);
	await expect(panel).toHaveAttribute("data-glass-sheet", "near");
	await expect(panel).toHaveCSS("border-top-left-radius", "18px");
	await expect(panel.getByRole("textbox", { name: "Message Kite AI" })).toBeEnabled();
	expect(errors).toEqual([]);
	await page.context().close();
});

test("the send review of an AI draft is a glass dialog with the design's primary action", async ({ browser }) => {
	const { id: keyId, key } = await createMcpKey(
		account.api,
		"Glass send review",
		["mcp:read", "mcp:draft", "mcp:request-send"],
		[account.mailboxId],
	);
	const callTool = async (name: string, args: Record<string, unknown>) => {
		const response = await mcpCall(account.api, key, "tools/call", {
			name,
			arguments: { mailboxId: account.mailboxId, ...args },
		});
		const result = response.result as { content: { text: string }[]; isError?: boolean };
		expect(result.isError, result.content[0]?.text).toBeFalsy();
		return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
	};
	const draft = await callTool("draft_email", {
		to: "stranger@outside.test",
		subject: "Figures",
		body: "Here are the figures you asked for.",
	});
	const { revision } = await callTool("get_email", { emailId: draft.draftId });
	const request = await callTool("request_send", { draftId: draft.draftId, expectedRevision: revision });

	const { page, errors } = await openPage(browser);
	await page.goto(new URL(request.reviewUrl as string).pathname);
	const dialog = page.getByRole("dialog", { name: "Review email before sending" });
	await expect(dialog.locator("[data-send-review-unfamiliar]")).toBeVisible({ timeout: 60_000 });
	await expect(dialog.locator(".ui-dialog")).toHaveCSS("border-top-left-radius", "18px");
	await expect(dialog.getByRole("button", { name: /send/i }).last()).toHaveClass(/ui-btn-primary/);
	await dialog.getByRole("button", { name: "Cancel" }).click();
	await expect(dialog).toHaveCount(0);
	await account.api.delete(`/api/agent/mcp-keys?id=${keyId}`);
	expect(errors).toEqual([]);
	await page.context().close();
});

test("Money Watch is in glass, with its tabs, drawer and dialogs", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await page.goto("/finance");
	const row = page.locator("[data-finance-row]", { hasText: "Skyline Hosting" });
	await expect(row).toBeVisible({ timeout: 60_000 });
	await expect(page.locator('main [data-area="finance"]')).toHaveCount(1);
	await expect(page.locator('[data-glass-sheet="near"]:has(main [data-area="finance"])')).toHaveCount(1);
	await expect(page.locator("[data-finance-totals]")).toHaveCSS("border-top-left-radius", "14px");

	const tabs = page.locator("[data-finance-tabs]");
	await expect(tabs.locator('[aria-current="page"]')).toHaveCSS("border-bottom-width", "0px");

	await row.getByRole("button", { name: /^Skyline Hosting/ }).click();
	const drawer = page.locator("[data-finance-drawer]");
	await expect(drawer.getByText("Skyline Hosting").first()).toBeVisible();
	await expect(drawer).toHaveAttribute("data-area", "finance");
	await page.keyboard.press("Escape");
	await expect(drawer).toHaveCount(0);

	await tabs.getByRole("link", { name: "Payments" }).click();
	await expect(page).toHaveURL(/tab=payments/);
	await expect(tabs.locator('[aria-current="page"]')).toHaveText("Payments");
	expect(errors).toEqual([]);
	await page.context().close();
});

test("on a phone the assistant fills the screen and Money Watch does not scroll sideways", async ({ browser }) => {
	const { page, errors } = await openPage(browser, { width: 390, height: 844 });
	await page.goto("/finance");
	await expect(page.locator("[data-finance-row]").first()).toBeVisible({ timeout: 60_000 });
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

	await page.goto("/inbox");
	const compose = page.locator("[data-mobile-compose-fab]");
	await expect(compose).toBeVisible();
	const panel = await openAssistant(page);
	await expect(panel).toHaveCSS("border-bottom-left-radius", "0px");
	const box = (await panel.boundingBox())!;
	expect(box.width).toBe(390);
	// The compose button would lie on the chat's send button.
	await expect(compose).toHaveCount(0);
	await panel.getByRole("button", { name: "Close assistant" }).click();
	await expect(compose).toBeVisible();
	expect(errors).toEqual([]);
	await page.context().close();
});

test("at night For you, the assistant and Money Watch are written in light ink", async ({ browser }) => {
	const { page, errors } = await openPage(browser);
	await page.context().addInitScript(() => localStorage.setItem("kite-theme", "dark"));
	await page.goto("/for-you");
	await expect(entry(page, replySubject)).toBeVisible({ timeout: 60_000 });
	await expectNightText(entry(page, replySubject).getByText(replySubject));

	await page.goto("/finance");
	const row = page.locator("[data-finance-row]", { hasText: "Skyline Hosting" });
	await expect(row).toBeVisible({ timeout: 60_000 });
	await expectNightText(row.getByText("Skyline Hosting").first());
	// The Paid chip's own night green (glass-finance.css).
	expect(await token(page.locator('main [data-area="finance"]'), "--color-emerald-800")).toBe("#a7f3d0");

	await page.goto("/inbox");
	const panel = await openAssistant(page);
	await expectNightText(panel.getByRole("textbox", { name: "Message Kite AI" }));
	expect(errors).toEqual([]);
	await page.context().close();
});

/** Whether a stylesheet with a rule naming `marker` is in the document. */
const hasRule = (page: Page, marker: string) =>
	page.evaluate(
		(name) =>
			[...document.styleSheets].some((sheet) => [...sheet.cssRules].some((rule) => rule.cssText.includes(name))),
		marker,
	);
/** glass-assistant.css and glass-finance.css, each by a rule that is in no other stylesheet. */
const hasAssistantStylesheet = (page: Page) => hasRule(page, ".agent-head");
const hasFinanceStylesheet = (page: Page) => hasRule(page, ".money-tabs");

test("a mail folder loads neither area's stylesheet until the assistant is opened", async ({ browser }) => {
	for (const design of ["classic", "glass"] as const) {
		const { page } = await openPage(browser, { design });
		await page.goto("/inbox");
		await expect(page.getByTestId("command-center-for-you")).toBeVisible({ timeout: 60_000 });
		// The composer's code arrives on its own after the folder does; give it and the rest the time to.
		await page.waitForLoadState("networkidle");
		expect(await hasAssistantStylesheet(page), design).toBe(false);
		expect(await hasFinanceStylesheet(page), design).toBe(false);
		await openAssistant(page);
		await expect.poll(() => hasAssistantStylesheet(page), { message: design }).toBe(true);
		await page.context().close();
	}
});

test("the classic design has none of it", async ({ browser }) => {
	const { page, errors } = await openPage(browser, { design: "classic" });
	await page.goto("/finance");
	await expect(page.locator("[data-finance-row]").first()).toBeVisible({ timeout: 60_000 });
	await expect(page.locator("html")).not.toHaveAttribute("data-design", /.*/);
	expect(await token(page.locator('main [data-area="finance"]'), "--area-accent")).toBe("");
	await expect(page.locator('[data-finance-tabs] [aria-current="page"]')).toHaveCSS("border-bottom-width", "2px");

	await page.goto("/inbox");
	const panel = await openAssistant(page);
	await expect(panel).not.toHaveAttribute("data-glass-sheet", /.*/);
	await expect(panel).toHaveClass(/bg-white/);
	await expect(panel).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
	expect(errors).toEqual([]);
	await page.context().close();
});
