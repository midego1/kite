import { errors, expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { STORAGE_STATE, SUPPORT_ADDRESS } from "./support/constants";
import { apiContext, deliverInbound, uniqueToken, waitForStartupScreen } from "./support/helpers";
import { openPalette } from "./support/module-flows";
import type { StoredMessage } from "./support/helpers-types";

let api: APIRequestContext;

test.beforeAll(async () => {
	api = await apiContext(STORAGE_STATE);
});

test.afterAll(async () => {
	await api.dispose();
});

const LIST_ACTION_ERROR = "Could not update the messages. Please try again.";

async function deliver(label: string, from = `"Outside Sender" <sender@outside.test>`) {
	const subject = `${label} ${uniqueToken()}`;
	const message = await deliverInbound(api, { from, to: SUPPORT_ADDRESS, subject });
	return { subject, message };
}

/** The list row for a subject; its actions only take pointer events while hovered. */
function messageRow(page: Page, subject: string) {
	return page
		.getByRole("main")
		.locator("div.group")
		.filter({ has: page.getByText(subject, { exact: true }) })
		.last();
}

type MessageState = StoredMessage & { snoozedUntil?: string | null; folderId?: string | null };

async function readMessage(id: string): Promise<MessageState> {
	const response = await api.get(`/api/messages/${id}`);
	expect(response.ok(), await response.text()).toBe(true);
	return ((await response.json()) as { message: MessageState }).message;
}

async function snooze(id: string) {
	const snoozedUntil = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
	const response = await api.post(`/api/messages/${id}/snooze`, { data: { snoozedUntil } });
	expect(response.ok(), await response.text()).toBe(true);
}

/**
 * Runs a bulk toolbar action by its label, whether the default split-pane list has room to show it inline or,
 * too narrow for that, it only reaches through "More actions": what fits there is measured against the
 * panel's actual width, not a fixed set.
 */
async function clickBulkAction(page: Page, action: string) {
	const toolbar = page.getByTestId("bulk-toolbar");
	const inline = toolbar.getByRole("button", { name: action, exact: true });
	if (await inline.isVisible()) {
		await inline.click();
		return;
	}
	await toolbar.getByRole("button", { name: "More actions" }).click();
	await page.getByRole("menu").getByRole("menuitem", { name: action, exact: true }).click();
}

async function moveSelectionToInbox(page: Page, subject: string) {
	await messageRow(page, subject).getByRole("checkbox").check();
	// The default split-pane list has no room for "Move to" inline, so it is reached through "More actions"
	// instead; the keyboard opens its submenu without a pointer path across the other items first.
	const inline = page.getByRole("button", { name: "Move to", exact: true }).first();
	if (await inline.isVisible()) {
		await inline.click();
		await page.getByRole("menuitem", { name: "Inbox", exact: true }).click();
		return;
	}
	await page.getByTestId("bulk-toolbar").getByRole("button", { name: "More actions" }).click();
	const menu = page.getByRole("menu");
	await menu.getByRole("menuitem", { name: "Move to", exact: true }).press("ArrowRight");
	await menu.getByRole("menuitem", { name: "Inbox", exact: true }).click();
}

test("replying to mail sent from the mailbox's own address addresses that sender", async ({ page }) => {
	const { subject, message } = await deliver("Own alias", `"Support Desk" <${SUPPORT_ADDRESS}>`);
	await page.goto(`/inbox/${message.id}`);
	await expect(page.getByRole("heading", { name: subject })).toBeVisible();
	await page
		.getByRole("button", { name: /^Reply( \(r\))?$/ })
		.first()
		.click();

	await expect(page.getByText("Sender address is required")).toHaveCount(0);
	await expect(page.getByLabel("Subject")).toHaveValue(`Re: ${subject}`);
	await expect(page.getByRole("button", { name: new RegExp(`^Remove .*${SUPPORT_ADDRESS}`) })).toBeVisible();
	await expect
		.poll(async () => {
			const params = new URLSearchParams({ status: "draft", q: subject, limit: "5" });
			const data = (await (await api.get(`/api/messages?${params}`)).json()) as {
				messages: { subject: string | null; toAddr: string | null }[];
			};
			return data.messages.find((draft) => draft.subject === `Re: ${subject}`)?.toAddr ?? null;
		})
		.toContain(SUPPORT_ADDRESS);
});

test("Move to Inbox from Snoozed ends the snooze and the message shows in the inbox", async ({ page }) => {
	const { subject, message } = await deliver("Unsnooze by moving");
	await snooze(message.id);
	await page.goto("/snoozed");
	await expect(messageRow(page, subject)).toBeVisible();

	await moveSelectionToInbox(page, subject);
	await expect(page.getByRole("main").getByText(subject, { exact: true })).toHaveCount(0);
	await expect.poll(async () => (await readMessage(message.id)).snoozedUntil ?? null).toBeNull();

	await page.goto("/inbox");
	await expect(messageRow(page, subject)).toBeVisible();
});

test("a custom folder's Move to menu offers Inbox", async ({ page }) => {
	const { subject, message } = await deliver("Back from a folder");
	const created = await api.post("/api/folders", {
		data: { mailboxId: message.mailboxId, name: `Folder ${uniqueToken()}` },
	});
	expect(created.ok(), await created.text()).toBe(true);
	const folder = (await created.json()) as { id: string };
	const moved = await api.post("/api/messages/bulk", {
		data: { action: "folder", folderId: folder.id, messageIds: [message.id] },
	});
	expect(moved.ok(), await moved.text()).toBe(true);

	await page.goto(`/folders/${folder.id}`);
	await expect(messageRow(page, subject)).toBeVisible();
	await moveSelectionToInbox(page, subject);
	await expect.poll(async () => (await readMessage(message.id)).folderId ?? null).toBeNull();
	await page.goto("/inbox");
	await expect(messageRow(page, subject)).toBeVisible();
});

test("a failed list action tells the user instead of failing silently", async ({ page }) => {
	const { subject } = await deliver("Failing action");
	await page.goto("/inbox");
	const row = messageRow(page, subject);
	await expect(row).toBeVisible();
	await page.route("**/api/messages/bulk", (route) =>
		route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"Simulated failure"}' }),
	);

	await row.hover();
	await row.getByRole("button", { name: "Archive" }).click();
	await expect(page.getByText(LIST_ACTION_ERROR)).toBeVisible();
	await expect(row).toBeVisible();

	await row.getByRole("checkbox").check();
	await clickBulkAction(page, "Archive");
	await expect(page.getByText(LIST_ACTION_ERROR)).toBeVisible();

	await page.unroute("**/api/messages/bulk");
	await page.goto("/inbox");
	await expect(messageRow(page, subject)).toBeVisible();
});

/** Opens a message in the reader once its keys work: the search hint shows the preference loaded, the screen is gone. */
async function openMessage(page: Page, id: string, subject: string) {
	await page.goto(`/inbox/${id}`);
	await expect(page.getByRole("heading", { name: subject })).toBeVisible();
	await expect(page.getByPlaceholder("Search mail (press / to focus)")).toBeVisible();
	await waitForStartupScreen(page);
}

/** No reply or forward draft was saved for this subject, given the time a composer takes to save one. */
async function expectNoDraftAbout(subject: string) {
	await new Promise((resolve) => setTimeout(resolve, 2_000));
	const response = await api.get("/api/messages?status=draft&limit=100");
	expect(response.ok()).toBe(true);
	const { messages } = (await response.json()) as { messages: { subject: string | null }[] };
	expect(messages.filter((draft) => draft.subject?.includes(subject))).toEqual([]);
}

test("g then i goes to the inbox, after a stray key and with Shift for g !", async ({ page }) => {
	await page.goto("/starred");
	// The hint appears once the shortcuts preference has loaded, which is when the key bindings attach; they act
	// once the startup screen has gone.
	await expect(page.getByPlaceholder("Search mail (press / to focus)")).toBeVisible();
	await waitForStartupScreen(page);

	await page.keyboard.press("g");
	await page.keyboard.press("i");
	await expect(page).toHaveURL(/\/inbox$/);

	await page.keyboard.press("q");
	await page.keyboard.press("g");
	await page.keyboard.press("t");
	await expect(page).toHaveURL(/\/sent$/);

	await page.keyboard.press("g");
	await page.keyboard.press("Shift+Digit1");
	await expect(page).toHaveURL(/\/spam$/);
});

test("g then c opens Calendar and g then f opens Drive, listed in the overview and the palette", async ({ page }) => {
	await page.goto("/inbox");
	await expect(page.getByPlaceholder("Search mail (press / to focus)")).toBeVisible();
	await waitForStartupScreen(page);

	await page.keyboard.press("Shift+Slash");
	const help = page.getByRole("dialog", { name: "Keyboard Shortcuts" });
	for (const [label, keys] of [
		["Open Calendar", "G C"],
		["Open Drive", "G F"],
	])
		await expect(help.locator("div").filter({ hasText: label }).filter({ hasText: keys }).last()).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(help).toHaveCount(0);

	const search = await openPalette(page);
	await search.fill("open drive");
	await expect(page.getByRole("option", { name: /Open Drive/ }).getByLabel("Shortcut g f")).toBeVisible();
	await search.fill("open calendar");
	await expect(page.getByRole("option", { name: /Open Calendar/ }).getByLabel("Shortcut g c")).toBeVisible();
	await page.keyboard.press("Escape");
	// The hotkey buffer keeps presses for 800 ms, which would join the next sequence.
	await page.waitForTimeout(900);

	// From an open message the second key is not the reader's own: g f does not forward, g c does not compose.
	const { subject, message } = await deliver("Go to modules");
	await openMessage(page, message.id, subject);
	await page.keyboard.press("g");
	await page.keyboard.press("f");
	await expect(page).toHaveURL(/\/drive$/);
	await expect(page.getByLabel("Subject", { exact: true })).toHaveCount(0);
	await openMessage(page, message.id, subject);
	await page.keyboard.press("g");
	await page.keyboard.press("c");
	await expect(page).toHaveURL(/\/calendar$/);
	await expect(page.getByLabel("Subject", { exact: true })).toHaveCount(0);
	await expectNoDraftAbout(subject);
});

test("g then a goes to Archived from an open message without replying to all", async ({ page }) => {
	const { subject, message } = await deliver("Go to archived");
	await openMessage(page, message.id, subject);
	await page.keyboard.press("g");
	await page.keyboard.press("a");
	await expect(page).toHaveURL(/\/archived$/);
	await expect(page.getByLabel("Subject", { exact: true })).toHaveCount(0);
	await expectNoDraftAbout(subject);
});

test("unmodified c opens Compose but copy chords outside inputs do not", async ({ page }) => {
	await page.goto("/inbox");
	await expect(page.getByPlaceholder("Search mail (press / to focus)")).toBeVisible();
	await waitForStartupScreen(page);
	for (const modifier of ["Control", "Meta"]) {
		const prevented = await page.evaluate((modifier) => {
			const event = new KeyboardEvent("keydown", {
				key: "c",
				bubbles: true,
				cancelable: true,
				ctrlKey: modifier === "Control",
				metaKey: modifier === "Meta",
			});
			document.body.dispatchEvent(event);
			return event.defaultPrevented;
		}, modifier);
		expect(prevented).toBe(false);
		await expect(page.getByLabel("Subject", { exact: true })).toHaveCount(0);
	}
	await page.keyboard.press("c");
	await expect(page.getByLabel("Subject", { exact: true })).toBeVisible();
});

test("a Cmd or Ctrl chord neither starts a sequence nor opens the shortcuts help", async ({ page }) => {
	await page.goto("/starred");
	await expect(page.getByPlaceholder("Search mail (press / to focus)")).toBeVisible();
	await waitForStartupScreen(page);

	// Observe the whole window, failing as soon as an unintended navigation commits.
	const staysOnStarred = expect(
		page.waitForURL(/\/inbox$/, { timeout: 5_000, waitUntil: "commit" }),
	).rejects.toBeInstanceOf(errors.TimeoutError);
	for (const chord of ["Meta+g", "Control+g"]) {
		await page.keyboard.press(chord);
		await page.keyboard.press("i");
	}
	await staysOnStarred;
	await expect(page).toHaveURL(/\/starred$/);

	const prevented = await page.evaluate(() => {
		const event = new KeyboardEvent("keydown", {
			key: "?",
			bubbles: true,
			cancelable: true,
			metaKey: true,
			shiftKey: true,
		});
		document.body.dispatchEvent(event);
		return event.defaultPrevented;
	});
	expect(prevented).toBe(false);
	const help = page.getByRole("dialog", { name: "Keyboard Shortcuts" });
	await expect(help).toHaveCount(0);

	await page.keyboard.press("Shift+Slash");
	await expect(help).toBeVisible();
});

test("a browser chord cancels a pending navigation sequence", async ({ page }) => {
	await page.goto("/starred");
	await expect(page.getByPlaceholder("Search mail (press / to focus)")).toBeVisible();
	await waitForStartupScreen(page);

	for (const modifier of ["Meta", "Control", "Alt"]) {
		await page.keyboard.press("g");
		await page.keyboard.press(`${modifier}+c`);
		// Shortcut actions prevent the completing key synchronously, even when navigation would be slow.
		const prevented = await page.evaluate(() => {
			const event = new KeyboardEvent("keydown", { key: "i", bubbles: true, cancelable: true });
			document.body.dispatchEvent(event);
			return event.defaultPrevented;
		});
		expect(prevented).toBe(false);
	}
	await expect(page).toHaveURL(/\/starred$/);
	await page.keyboard.press("g");
	await page.keyboard.press("i");
	await expect(page).toHaveURL(/\/inbox$/);
});

test("unsnoozes mail moved from Spam to Inbox so it becomes visible", async ({ page }) => {
	const { subject, message } = await deliver("Unsnooze from spam");
	await snooze(message.id);
	const reported = await api.post("/api/messages/bulk", {
		data: { action: "spam", messageIds: [message.id] },
	});
	expect(reported.ok(), await reported.text()).toBe(true);
	await page.goto("/spam");
	await expect(messageRow(page, subject)).toBeVisible();

	await moveSelectionToInbox(page, subject);
	await expect.poll(async () => (await readMessage(message.id)).snoozedUntil ?? null).toBeNull();
	await page.goto("/inbox");
	await expect(messageRow(page, subject)).toBeVisible();
});
