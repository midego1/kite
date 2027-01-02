import { expect, test, type Page, type Route } from "@playwright/test";
import { STORAGE_STATE, SUPPORT_ADDRESS } from "./support/constants";
import { apiContext, deliverInbound, setSendingSettings, uniqueToken, waitForMessage } from "./support/helpers";

/**
 * What Kite says about a message whose Undo was answered late or not at all: never "Message sent" for a draft, and
 * what is true once the server told (src/components/compose/undo-send-client.ts).
 */

const RECIPIENT = "receiver@e2e.test";
const WINDOW_SECONDS = 5;
const STATUS = /\/api\/messages\/msg_[^/]+\/status$/;

const undoBar = (page: Page) => page.getByRole("status").filter({ hasText: /Sending in \d+s/ });
const composer = (page: Page) => page.locator("[data-compose-sheet]");

test.beforeAll(async () => {
	const api = await apiContext(STORAGE_STATE);
	await setSendingSettings(api, { previewEnabled: false, undoSeconds: WINDOW_SECONDS });
	await api.dispose();
});

test.afterAll(async () => {
	const api = await apiContext(STORAGE_STATE);
	await setSendingSettings(api, { previewEnabled: false, undoSeconds: 0 });
	await api.dispose();
});

/** Every notice the page ever shows, so one that was up for a moment counts too. */
async function recordNotices(page: Page) {
	await page.addInitScript(() => {
		const seen: string[] = [];
		Object.assign(window, { seenNotices: seen });
		new MutationObserver(() => {
			for (const node of document.querySelectorAll('[role="status"], [role="alert"]')) {
				const text = node.textContent ?? "";
				if (seen.at(-1) !== text) seen.push(text);
			}
		}).observe(document, { childList: true, subtree: true, characterData: true });
	});
}
const notices = (page: Page) =>
	page.evaluate(() => (window as unknown as { seenNotices: string[] }).seenNotices.join("\n"));

async function sendFromPopup(page: Page) {
	const subject = `Undo truth ${uniqueToken()}`;
	await page.goto("/inbox");
	await page.getByRole("button", { name: "Compose new email", exact: true }).click();
	const to = composer(page).getByLabel("To", { exact: true });
	await to.fill(RECIPIENT);
	await to.press("Enter");
	await composer(page).getByLabel("Subject").fill(subject);
	await composer(page).getByRole("textbox", { name: "Message body" }).fill("Held for a moment.");
	await composer(page).getByRole("button", { name: "Send", exact: true }).click();
	await expect(undoBar(page)).toBeVisible();
	return subject;
}

async function sendDockedReply(page: Page) {
	const subject = `Undo truth reply ${uniqueToken()}`;
	const api = await apiContext(STORAGE_STATE);
	const received = await deliverInbound(api, {
		from: "sender@elsewhere.example",
		to: SUPPORT_ADDRESS,
		subject,
		text: "Please answer.",
	});
	await api.dispose();
	await page.goto(`/inbox/${received.id}`);
	await page
		.getByRole("button", { name: /^Reply to / })
		.first()
		.click();
	const body = page.locator('[data-compose-sheet="inline"]').getByRole("textbox", { name: "Message body" });
	await expect(body).toHaveAttribute("contenteditable", "true");
	await body.fill("Held for a moment.");
	await composer(page).getByRole("button", { name: "Send", exact: true }).click();
	await expect(undoBar(page)).toBeVisible();
	return `Re: ${subject}`;
}

async function isDraft(subject: string) {
	const api = await apiContext(STORAGE_STATE);
	await waitForMessage(api, subject, { status: "draft" });
	await api.dispose();
}

/** The server takes the message back, and `then` decides what becomes of its answer. */
const undoAnswer = (page: Page, then: (route: Route, answer: Awaited<ReturnType<Route["fetch"]>>) => Promise<void>) =>
	page.route("**/api/send/undo", async (route) => then(route, await route.fetch()));

for (const [name, send] of [
	["popup", sendFromPopup],
	["docked reply", sendDockedReply],
] as const) {
	test(`an Undo answered after the countdown never says the message was sent (${name})`, async ({ page }) => {
		await recordNotices(page);
		await undoAnswer(page, async (route, answer) => {
			await new Promise((resolve) => setTimeout(resolve, (WINDOW_SECONDS + 1) * 1000));
			await route.fulfill({ response: answer });
		});
		const subject = await send(page);
		await undoBar(page).getByRole("button", { name: "Undo" }).click();
		await expect(page.getByText("Sending undone")).toBeVisible();
		await expect(composer(page).getByRole("textbox", { name: "Message body" })).toContainText("Held for a moment.");
		const said = await notices(page);
		expect(said).not.toContain("Message sent");
		expect(said).toContain("Undoing…");
		await isDraft(subject);
	});

	test(`an Undo whose answer is lost still opens the draft (${name})`, async ({ page }) => {
		await recordNotices(page);
		await undoAnswer(page, (route) => route.abort("connectionreset"));
		const subject = await send(page);
		await undoBar(page).getByRole("button", { name: "Undo" }).click();
		await expect(page.getByText("Sending undone")).toBeVisible();
		await expect(composer(page).getByRole("textbox", { name: "Message body" })).toContainText("Held for a moment.");
		await expect(undoBar(page)).toHaveCount(0);
		await page.waitForTimeout(WINDOW_SECONDS * 1000);
		const said = await notices(page);
		expect(said).not.toContain("Message sent");
		expect(said).not.toContain("Could not undo send");
		await isDraft(subject);
	});
}

test("with the connection gone nothing is claimed until the server can be asked", async ({ page }) => {
	await recordNotices(page);
	await undoAnswer(page, (route) => route.abort("connectionreset"));
	let offline = true;
	await page.route(STATUS, (route) => (offline ? route.abort("internetdisconnected") : route.fallback()));
	const subject = await sendFromPopup(page);
	await undoBar(page).getByRole("button", { name: "Undo" }).click();
	await expect(page.getByText("Could not undo send")).toBeVisible();
	await expect(undoBar(page)).toHaveCount(0);
	await page.waitForTimeout(3_000);
	expect(await notices(page)).not.toMatch(/Message sent|Sending undone/);
	offline = false;
	await expect(page.getByText("Sending undone")).toBeVisible();
	expect(await notices(page)).not.toContain("Message sent");
	await isDraft(subject);
});

test("a send that fails after the countdown is not called sent", async ({ page }) => {
	await recordNotices(page);
	// Only what the page is told: the fake answers for a provider that refused the message.
	await page.route(STATUS, async (route) => {
		await route.fulfill({ json: { status: "failed" } });
	});
	await sendFromPopup(page);
	const bar = page.getByRole("status").filter({ hasText: "Sending failed:" });
	await expect(bar.getByRole("button", { name: "Edit" })).toBeVisible();
	expect(await notices(page)).not.toContain("Message sent");
	await bar.getByRole("button", { name: "Dismiss" }).click();
	await expect(bar).toHaveCount(0);
});

test("an Undo that never reached the server ends with the message sent, once it is", async ({ page }) => {
	await page.route("**/api/send/undo", (route) => route.abort("connectionrefused"));
	const subject = await sendFromPopup(page);
	await undoBar(page).getByRole("button", { name: "Undo" }).click();
	await expect(page.getByText("Could not undo send")).toBeVisible();
	await expect(page.getByText("Message sent")).toBeVisible({ timeout: 30_000 });
	// Not waited for: it is in Sent by the time Kite says so.
	const api = await apiContext(STORAGE_STATE);
	const listed = await (await api.get("/api/messages?status=sent&direction=outbound")).text();
	expect(listed).toContain(subject);
	await api.dispose();
});

test("an Undo that never gets an answer ends with what is true", async ({ page }) => {
	let undos = 0;
	await page.route("**/api/send/undo", () => {
		undos += 1;
		return new Promise(() => {});
	});
	const subject = await sendFromPopup(page);
	await undoBar(page).getByRole("button", { name: "Undo" }).click();
	await expect(page.getByText("Undoing…")).toBeVisible();
	await expect(page.getByText("Message sent")).toBeVisible({ timeout: 25_000 });
	await expect(page.getByText("Undoing…")).toHaveCount(0);
	expect(undos).toBe(1);
	const api = await apiContext(STORAGE_STATE);
	const listed = await (await api.get("/api/messages?status=sent&direction=outbound")).text();
	expect(listed.split(`"subject":"${subject}"`)).toHaveLength(2);
	await api.dispose();
});

for (const [name, send] of [
	["popup", sendFromPopup],
	["docked reply", sendDockedReply],
] as const)
	test(`an Undo that comes too late says that the message was sent (${name})`, async ({ page }) => {
		await recordNotices(page);
		await page.route("**/api/send/undo", async (route) => {
			await new Promise((resolve) => setTimeout(resolve, (WINDOW_SECONDS + 3) * 1000));
			await route.fallback();
		});
		await send(page);
		await undoBar(page).getByRole("button", { name: "Undo" }).click();
		await expect(page.getByText("Message sent")).toBeVisible({ timeout: 20_000 });
		expect(await notices(page)).not.toMatch(/Message not found|Could not undo send|Sending undone/);
	});

test("a docked reply is done when the countdown ends, also while its status cannot be read", async ({ page }) => {
	await recordNotices(page);
	let broken = true;
	await page.route(STATUS, (route) => (broken ? route.fulfill({ status: 500, json: {} }) : route.fallback()));
	await sendDockedReply(page);
	const reply = page.getByRole("button", { name: /^Reply to / }).first();
	await expect(reply).toHaveCount(0);
	await expect(undoBar(page)).toHaveCount(0, { timeout: 10_000 });
	await expect(reply).toBeVisible({ timeout: 2_000 });
	await page.waitForTimeout(3_000);
	expect(await notices(page)).not.toContain("Message sent");
	// The next reply can be written while the first one is still followed.
	await reply.click();
	await expect(page.locator('[data-compose-sheet="inline"]')).toBeVisible();
	broken = false;
	await expect(page.getByText("Message sent")).toBeVisible({ timeout: 20_000 });
	await expect(page.locator('[data-compose-sheet="inline"]')).toBeVisible();
});
