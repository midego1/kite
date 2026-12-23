import { expect, test, type Page } from "@playwright/test";
import { STORAGE_STATE, SUPPORT_ADDRESS } from "./support/constants";
import {
	apiContext,
	deliverInbound,
	setSendingSettings,
	uniqueToken,
	waitForMessage,
	waitForStartupScreen,
} from "./support/helpers";
import { chooseWindowOption, dockedComposer } from "./support/composer";
import { listActionsButton } from "./support/list-header";

// The reader after Zero's: replies open docked under the message instead of in a separate window, the
// sidebar carries the notices, and the app is dark unless the user picks otherwise.

async function deliverOne(label: string): Promise<string> {
	const api = await apiContext(STORAGE_STATE);
	const subject = `${label} ${uniqueToken()}`;
	await deliverInbound(api, {
		from: `"Inline Sender" <inline@outside.test>`,
		to: SUPPORT_ADDRESS,
		headers: { Cc: "colleague@outside.test" },
		subject,
		text: `Body of ${label}.`,
	});
	await api.dispose();
	return subject;
}

async function openMessage(page: Page, subject: string) {
	await page.goto("/inbox");
	await page
		.getByRole("list", { name: "Inbox" })
		.locator("[data-message-row]")
		.filter({ has: page.getByText(subject, { exact: true }) })
		.getByRole("link")
		.click();
	await expect(page.getByRole("heading", { level: 1, name: subject })).toBeVisible();
}

async function draftsFor(subject: string): Promise<{ subject: string | null; textBody?: string | null }[]> {
	const api = await apiContext(STORAGE_STATE);
	const params = new URLSearchParams({ status: "draft", q: subject, limit: "10" });
	const data = (await (await api.get(`/api/messages?${params}`)).json()) as {
		messages: { subject: string | null; snippet?: string | null }[];
	};
	await api.dispose();
	return data.messages.map((message) => ({ subject: message.subject, textBody: message.snippet }));
}

test("the reply box expands into the composer under the message, and a reply sent from it reaches Sent", async ({
	page,
}) => {
	const api = await apiContext(STORAGE_STATE);
	await setSendingSettings(api, { previewEnabled: false, undoSeconds: 0 });
	const subject = await deliverOne("Inline send");
	await openMessage(page, subject);

	await page.getByRole("button", { name: /^Reply to Inline Sender/ }).click();
	const composer = dockedComposer(page);
	await expect(composer).toBeVisible();
	await expect(page.getByRole("button", { name: "Minimize composer" })).toHaveCount(0);
	await expect(composer.getByRole("button", { name: /^Remove .*inline@outside\.test/ })).toBeVisible();
	const body = composer.getByRole("textbox", { name: "Message body" });
	await expect(body).toBeFocused();
	await body.pressSequentially("Thanks, sending this from the reader.");

	const sent = page.waitForResponse(
		(response) => response.url().endsWith("/api/send") && response.request().method() === "POST",
	);
	await composer.getByRole("button", { name: "Send", exact: true }).click();
	expect((await sent).ok()).toBe(true);
	await expect(dockedComposer(page)).toHaveCount(0);
	await expect(page.getByRole("button", { name: /^Reply to Inline Sender/ })).toBeVisible();

	await waitForMessage(api, `Re: ${subject}`, { status: "sent" });
	await api.dispose();
	await page.goto("/sent");
	await expect(page.getByRole("main").getByText(`Re: ${subject}`, { exact: true })).toBeVisible();
});

test("r, a and f open the reply, reply all and forward docked in the reader with the body focused", async ({
	page,
}) => {
	const subject = await deliverOne("Inline keys");
	await openMessage(page, subject);

	for (const [key, expected, cc] of [
		["r", `Re: ${subject}`, false],
		["a", `Re: ${subject}`, true],
		["f", `Fwd: ${subject}`, false],
	] as const) {
		await page.keyboard.press(key);
		const composer = dockedComposer(page);
		await expect(composer).toBeVisible();
		await expect(composer.getByLabel("Subject")).toHaveValue(expected);
		await expect(composer.getByRole("textbox", { name: "Message body" })).toBeFocused();
		if (cc) await expect(composer.getByText("colleague@outside.test").first()).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(composer).toHaveCount(0);
	}
});

test("Esc collapses the reply and keeps its draft, the reply box resumes it, and Pop out moves it to the window", async ({
	page,
}) => {
	const subject = await deliverOne("Inline draft");
	await openMessage(page, subject);

	await page.getByRole("button", { name: /^Reply to Inline Sender/ }).click();
	const composer = dockedComposer(page);
	const body = composer.getByRole("textbox", { name: "Message body" });
	await expect(body).toBeFocused();
	await body.pressSequentially("Kept after Escape");
	await page.keyboard.press("Escape");
	await expect(composer).toHaveCount(0);
	await expect
		.poll(async () => (await draftsFor(subject)).some((draft) => draft.textBody?.includes("Kept after Escape")))
		.toBe(true);

	// The reply box picks the same draft up again.
	await page.getByRole("button", { name: /^Reply to Inline Sender/ }).click();
	await expect(dockedComposer(page).getByRole("textbox", { name: "Message body" })).toContainText("Kept after Escape");

	await chooseWindowOption(dockedComposer(page), "Pop out composer");
	await expect(dockedComposer(page)).toHaveCount(0);
	const window = page.getByRole("region", { name: "Compose message" });
	await expect(window.getByRole("button", { name: "Minimize composer" })).toBeVisible();
	await expect(window.getByRole("textbox", { name: "Message body" })).toContainText("Kept after Escape");
	await window.getByRole("button", { name: "Close composer" }).click();
	expect((await draftsFor(subject)).filter((draft) => draft.subject === `Re: ${subject}`)).toHaveLength(1);
});

test("Kite starts dark, with the sidebar's sections and the list's search and chips", async ({ page }) => {
	await page.addInitScript(() => localStorage.removeItem("kite-theme"));
	await page.goto("/inbox");
	await expect(page.locator("html")).toHaveClass(/\bdark\b/);
	await expect(page.locator("html")).toHaveAttribute("data-style", "kite");
	const nav = page.getByRole("navigation", { name: "Kite" });
	await expect(nav.getByRole("button", { name: "More", exact: true })).toHaveAttribute("aria-expanded", "false");
	await expect(nav.getByRole("button", { name: "Folders", exact: true })).toHaveAttribute("aria-expanded", "false");
	await expect(nav.getByRole("button", { name: "Compose new email" })).toBeVisible();
	await expect(nav.getByRole("link", { name: "Settings" })).toBeVisible();
	const main = page.getByRole("main");
	await expect(main.getByRole("textbox", { name: /Search mail/ })).toBeVisible();
	await expect(main.getByRole("button", { name: "Unread", exact: true })).toHaveAttribute("aria-pressed", "false");
	await expect(main.getByRole("button", { name: "Starred", exact: true })).toHaveAttribute("aria-pressed", "false");
	await expect(listActionsButton(main)).toBeVisible();
});

function replyBox(page: Page) {
	return page.getByRole("button", { name: /^Reply to Inline Sender/ });
}

/** Opens the docked reply from the reply box and waits until its body has the focus, ready to type in. */
async function openReply(page: Page) {
	await replyBox(page).click();
	const body = dockedComposer(page).getByRole("textbox", { name: "Message body" });
	await expect(body).toBeFocused();
	return body;
}

async function openRow(page: Page, subject: string) {
	await page
		.getByRole("list", { name: "Inbox" })
		.locator("[data-message-row]")
		.filter({ has: page.getByText(subject, { exact: true }) })
		.getByRole("link")
		.click();
	await expect(page.getByRole("heading", { level: 1, name: subject })).toBeVisible();
}

test("opening another message collapses the docked reply with its draft, and the first message resumes it", async ({
	page,
}) => {
	const first = await deliverOne("Inline switch one");
	const second = await deliverOne("Inline switch two");
	await openMessage(page, first);
	await openReply(page);
	await dockedComposer(page).getByRole("textbox", { name: "Message body" }).pressSequentially("Kept across messages");

	await openRow(page, second);
	await expect(dockedComposer(page)).toHaveCount(0);
	await expect(replyBox(page)).toBeVisible();

	await openRow(page, first);
	await openReply(page);
	await expect(dockedComposer(page).getByRole("textbox", { name: "Message body" })).toContainText(
		"Kept across messages",
	);
	await page.keyboard.press("Escape");
	expect((await draftsFor(first)).filter((draft) => draft.subject === `Re: ${first}`)).toHaveLength(1);
});

test("leaving the reader while a reply is docked closes it, keeps the draft, and the reply box resumes it", async ({
	page,
}) => {
	const subject = await deliverOne("Inline leave");
	await openMessage(page, subject);
	await openReply(page);
	await dockedComposer(page).getByRole("textbox", { name: "Message body" }).pressSequentially("Kept while away");

	await page
		.getByRole("navigation", { name: "Kite" })
		.getByRole("link", { name: /^Starred\b/ })
		.click();
	await expect(page).toHaveURL(/\/starred$/);
	await expect(page.getByRole("region", { name: "Compose message" })).toHaveCount(0);

	// Back without reloading the page, which would forget what the reply box can resume.
	await page
		.getByRole("navigation", { name: "Kite" })
		.getByRole("link", { name: /^Inbox\b/ })
		.click();
	await openRow(page, subject);
	await openReply(page);
	await expect(dockedComposer(page).getByRole("textbox", { name: "Message body" })).toContainText("Kept while away");
	await page.keyboard.press("Escape");
});

test("r, Esc and r again resume one draft, and Esc gives the focus to the reply box", async ({ page }) => {
	const subject = await deliverOne("Inline resume");
	await openMessage(page, subject);
	await page.keyboard.press("r");
	const body = dockedComposer(page).getByRole("textbox", { name: "Message body" });
	await expect(body).toBeFocused();
	await body.pressSequentially("One draft only");
	await page.keyboard.press("Escape");
	await expect(dockedComposer(page)).toHaveCount(0);
	await expect(replyBox(page)).toBeFocused();

	await page.keyboard.press("r");
	await expect(dockedComposer(page).getByRole("textbox", { name: "Message body" })).toContainText("One draft only");
	await page.keyboard.press("Escape");
	await expect
		.poll(async () => (await draftsFor(subject)).filter((draft) => draft.subject === `Re: ${subject}`).length)
		.toBe(1);
});

test("a docked reply can be undone after opening another message, and the reply box never resumes a sent draft", async ({
	page,
}) => {
	const api = await apiContext(STORAGE_STATE);
	await setSendingSettings(api, { previewEnabled: false, undoSeconds: 10 });
	try {
		const first = await deliverOne("Inline undo one");
		const second = await deliverOne("Inline undo two");
		await openMessage(page, first);
		await openReply(page);
		const composer = dockedComposer(page);
		await composer.getByRole("textbox", { name: "Message body" }).pressSequentially("Undo me later");
		await composer.getByRole("button", { name: "Send", exact: true }).click();
		const undoBar = page.getByRole("status").filter({ hasText: /Sending in \d+s/ });
		await expect(undoBar).toBeVisible();

		// The undo window outlives the reader it started in.
		await openRow(page, second);
		await expect(undoBar).toBeVisible();
		await undoBar.getByRole("button", { name: "Undo" }).click();
		// No reader hosts the reply any more, so it comes back in the floating composer.
		const window = page.getByRole("region", { name: "Compose message" });
		await expect(window.getByRole("button", { name: "Minimize composer" })).toBeVisible();
		await expect(window.getByRole("textbox", { name: "Message body" })).toContainText("Undo me later");
		// Taken back, it has no bar any more. Shorter than its undo window, which would hide a bar left behind.
		await expect(undoBar).toHaveCount(0, { timeout: 3_000 });
		await window.getByRole("button", { name: "Delete draft" }).click();
		await expect(page.getByRole("region", { name: "Compose message" })).toHaveCount(0);

		// Sent, then the window runs out: nothing offers the sent draft again.
		await openRow(page, first);
		await openReply(page);
		await dockedComposer(page).getByRole("textbox", { name: "Message body" }).pressSequentially("Sent for real");
		await dockedComposer(page).getByRole("button", { name: "Send", exact: true }).click();
		await expect(undoBar).toBeVisible();
		await expect(undoBar).toHaveCount(0, { timeout: 20_000 });
		await waitForMessage(api, `Re: ${first}`, { status: "sent" });
		await openReply(page);
		const fresh = dockedComposer(page).getByRole("textbox", { name: "Message body" });
		await expect(fresh).toBeFocused();
		await expect(fresh).not.toContainText("Sent for real");
		await dockedComposer(page).getByRole("button", { name: "Delete draft" }).click();
	} finally {
		await setSendingSettings(api, { previewEnabled: false, undoSeconds: 0 });
		await api.dispose();
	}
});

test("with the preview on, a docked reply goes out through the preview and the reply box starts afresh", async ({
	page,
}) => {
	const api = await apiContext(STORAGE_STATE);
	await setSendingSettings(api, { previewEnabled: true, undoSeconds: 0 });
	try {
		const subject = await deliverOne("Inline preview");
		await openMessage(page, subject);
		await openReply(page);
		const composer = dockedComposer(page);
		await composer.getByRole("textbox", { name: "Message body" }).pressSequentially("Through the preview");
		await composer.getByRole("button", { name: "Review send" }).click();
		const dialog = page.getByRole("dialog", { name: "Preview email before sending" });
		await expect(dialog.getByText(`Re: ${subject}`)).toBeVisible();
		await dialog.getByRole("button", { name: "Confirm and send" }).click();
		await expect(dockedComposer(page)).toHaveCount(0);
		await waitForMessage(api, `Re: ${subject}`, { status: "sent" });
		await openReply(page);
		await expect(dockedComposer(page).getByRole("textbox", { name: "Message body" })).not.toContainText(
			"Through the preview",
		);
		await dockedComposer(page).getByRole("button", { name: "Delete draft" }).click();
	} finally {
		await setSendingSettings(api, { previewEnabled: false, undoSeconds: 0 });
		await api.dispose();
	}
});

test("a theme stored as Match system follows the system instead of the dark default", async ({ browser }) => {
	for (const colorScheme of ["light", "dark"] as const) {
		const context = await browser.newContext({ storageState: STORAGE_STATE, colorScheme });
		await context.addInitScript(() => localStorage.setItem("kite-theme", "system"));
		const page = await context.newPage();
		await page.goto("/inbox");
		await expect(page.getByRole("main")).toBeVisible();
		if (colorScheme === "dark") await expect(page.locator("html")).toHaveClass(/\bdark\b/);
		else await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
		await context.close();
	}
});

test("notices show over the page while the sidebar is the icon rail and on phones", async ({ browser }) => {
	const pending = (page: Page) =>
		page.route("**/api/migrations/pending", (route) =>
			route.fulfill({ json: { pending: 1, names: ["0001_add_column.sql"] } }),
		);
	const desktop = await browser.newContext({ storageState: STORAGE_STATE });
	const page = await desktop.newPage();
	await pending(page);
	const subject = await deliverOne("Inline notices");
	await openMessage(page, subject);
	const notice = page.getByRole("region", { name: "Database updates" });
	const nav = page.getByRole("navigation", { name: "Kite" });
	await expect(nav.getByRole("region", { name: "Database updates" })).toBeVisible();
	await page.getByRole("button", { name: "Collapse menu" }).click();
	await expect(notice).toHaveCount(1);
	await expect(notice).toBeVisible();
	await expect(nav.getByRole("region", { name: "Database updates" })).toHaveCount(0);
	await page.getByRole("button", { name: "Expand menu" }).click();
	await desktop.close();

	const phone = await browser.newContext({
		storageState: STORAGE_STATE,
		viewport: { width: 390, height: 844 },
		isMobile: true,
		hasTouch: true,
	});
	const phonePage = await phone.newPage();
	await pending(phonePage);
	await phonePage.goto("/inbox");
	await expect(phonePage.getByRole("region", { name: "Database updates" })).toBeVisible();
	await expect(phonePage.getByRole("dialog", { name: "Menu" })).toHaveCount(0);
	await phone.close();
});

test("a row's hover actions, the star first, get their own space clear of the sender at narrow and wide list widths", async ({
	page,
}) => {
	const subject = await deliverOne("Inline hover");
	await page.goto("/inbox");
	const list = page.getByRole("list", { name: "Inbox" });
	const row = list.locator("[data-message-row]").filter({ has: page.getByText(subject, { exact: true }) });
	await expect(row).toBeVisible();
	// Under the startup screen the handle's arrow keys do nothing.
	await waitForStartupScreen(page);
	const handle = page.getByRole("separator", { name: "Resize message list" });
	for (const key of ["ArrowLeft", "ArrowRight"] as const) {
		// As narrow as the list goes, then wide.
		await handle.focus();
		for (let step = 0; step < 30; step++) await page.keyboard.press(key);
		await row.hover();
		const archive = row.getByRole("button", { name: /^Archive/ });
		await expect(archive).toBeVisible();
		const pill = (await archive.locator('xpath=ancestor::div[contains(@class,"shadow-sm")][1]').boundingBox())!;
		// The sender's visible right edge: its text sits in a span the row truncates, so clip it to the ancestors.
		const senderRight = await row
			.getByText(/Inline Sender$/)
			.first()
			.evaluate((element) => {
				let right = element.getBoundingClientRect().right;
				for (let parent = element.parentElement; parent; parent = parent.parentElement)
					if (getComputedStyle(parent).overflowX === "hidden")
						right = Math.min(right, parent.getBoundingClientRect().right);
				return right;
			});
		const rowBox = (await row.boundingBox())!;
		expect(senderRight, key).toBeLessThanOrEqual(pill.x);
		expect(pill.x + pill.width, key).toBeLessThanOrEqual(rowBox.x + rowBox.width);
		// The star is the pill's first action, inside it, and the pill leaves the row's middle free for a click.
		const star = (await row.getByRole("button", { name: "Star", exact: true }).boundingBox())!;
		expect(star.x, key).toBeGreaterThanOrEqual(pill.x);
		expect(star.x + star.width, key).toBeLessThanOrEqual(pill.x + pill.width);
		const link = (await row.getByRole("link").boundingBox())!;
		expect(pill.y + pill.height, key).toBeLessThan(link.y + link.height / 2);
		await page.mouse.move(0, 0);
	}
});
