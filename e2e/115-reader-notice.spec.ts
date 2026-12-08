import { expect, test, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import { BASE_URL, DOMAIN, STORAGE_STATE } from "./support/constants";
import { useFakeProvider } from "./support/agent";
import {
	beginAutoReadSnapshot,
	createSignedInAccount,
	okJson,
	restoreAutoReadSnapshot,
	selectMailbox,
} from "./support/auto-read";
import { startFakeModel } from "./support/fake-model";
import type { FakeModel } from "./support/fake-model-types";
import { apiContext, postInbound, suppressMailboxTour, uniqueToken, waitForMessage } from "./support/helpers";
import { waitForFinishedJob } from "./support/triage";

// One message that raises everything the reader can say about mail: a phishing warning, an unverified sender, a new
// sender for the Screener, a mailing list and hidden remote images. The reader shows one notice, below the subject,
// sender and date and above the body, with the rest folded inside it.

let fake: FakeModel;
let api: APIRequestContext;

test.beforeAll(async () => {
	fake = await startFakeModel();
	api = await apiContext(STORAGE_STATE);
});

test.afterAll(async () => {
	await api.dispose();
	await fake.close();
});

test.beforeEach(async () => {
	await beginAutoReadSnapshot(api);
});

test.afterEach(async () => {
	await restoreAutoReadSnapshot();
});

async function loudMessage(prefix: string) {
	const username = `${prefix}${uniqueToken("")}`;
	const account = await createSignedInAccount(api, username);
	const { mailboxId } = account;
	await okJson(await account.api.put("/api/agent/settings", { data: { mailboxId, autonomy: "suggest" } }));
	// The Screener is turned on after Kite has read the message: it does not read mail from a sender still waiting.
	await okJson(await account.api.patch("/api/screener", { data: { mailboxId, enabled: false } }));
	const token = uniqueToken("loud");
	const domain = `${token}.invalid`;
	const subject = `Verify your account ${token}`;
	await postInbound(account.api, {
		from: `Account Team <alerts@${domain}>`,
		to: `${username}@${DOMAIN}`,
		subject,
		text: "Please verify your account. [[scenario:fyi]]",
		html: `<p>Please verify your account. [[scenario:fyi]]</p><p><a href="https://login.evil.test/account">https://bank.example.com/account</a></p><img src="https://images.${domain}/logo.png" alt="logo">`,
		headers: {
			"Authentication-Results": `mx.cloudflare.net; spf=fail smtp.mailfrom=bounce@${domain}; dmarc=none header.from=${domain}`,
			"List-Id": `Account news <news.${domain}>`,
			"List-Unsubscribe": `<https://lists.${domain}/leave>`,
		},
	});
	const message = await waitForMessage(account.api, subject, { status: "received" });
	expect((await waitForFinishedJob(account.api, mailboxId, message.id, "triage")).status).toBe("completed");
	await okJson(await account.api.patch("/api/screener", { data: { mailboxId, enabled: true, mode: "inbox" } }));
	return { account, message, subject, address: `alerts@${domain}` };
}

const notice = (page: Page) => page.locator("[data-reader-notice]");

for (const design of ["classic", "glass"] as const) {
	test(`${design}: every warning at once is one notice between the sender and the body`, async ({ browser }) => {
		const restore = await useFakeProvider(api, fake);
		let context: BrowserContext | undefined;
		try {
			const { account, message, subject, address } = await loudMessage(`rn${design[0]}`);
			context = await browser.newContext({
				baseURL: BASE_URL,
				storageState: await account.api.storageState(),
				viewport: { width: 1440, height: 900 },
			});
			const page = await context.newPage();
			await suppressMailboxTour(page);
			await selectMailbox(page, account.mailboxId);
			await page.addInitScript(
				([id, chosen]) => {
					localStorage.setItem("kite-session-user", id);
					localStorage.setItem("kite-inbox-design", chosen);
				},
				[account.id, design],
			);
			// Kite's list is held back, so the phishing warning arrives while a keyboard user is already in the notice.
			let release = () => {};
			const held = new Promise<void>((resolve) => (release = resolve));
			await page.route("**/api/agent/suggestions?*", async (route) => {
				await held;
				await route.continue();
			});
			await page.goto(`/inbox/${message.id}`);
			await expect(notice(page)).toHaveAttribute("data-reader-notice", "sender");
			await notice(page)
				.getByRole("button", { name: /^Why\?/ })
				.focus();
			release();
			await expect(notice(page)).toHaveAttribute("data-reader-notice", "phishing");
			await expect(notice(page).getByRole("button", { name: /^Why\?/ })).toBeFocused();

			await expect(notice(page)).toHaveCount(1);
			await expect(notice(page)).toHaveAttribute("data-reader-notice", "phishing");
			await expect(notice(page)).toHaveAttribute("role", "alert");
			await expect(notice(page)).toContainText("This message looks like phishing");
			// A screen reader gets every reason and every other item without opening anything.
			for (const words of [
				"A link shows one web address but opens a different one.",
				"This sender couldn't be fully verified",
				"has not written to this mailbox before",
				"mailing list",
			])
				await expect(notice(page)).toContainText(words);
			await expect(page.locator("[data-notice-item]")).toHaveCount(3);
			await expect(page.locator("[data-sender-auth-badge]")).toHaveCount(0);
			await expect(page.locator("[data-suggestion-card] [data-suggestion-block='phishing']")).toHaveCount(0);

			// Subject, then sender and date, then the notice, then the body, all without scrolling.
			const article = page.locator(`article[data-message-id="${message.id}"]`);
			const heading = page.getByRole("heading", { level: 1, name: subject });
			const sender = article.getByText(address).first();
			const images = article.locator("[data-remote-images]");
			const body = article.locator("iframe");
			await expect(body).toBeVisible();
			const boxes = await Promise.all(
				[heading, sender, notice(page), images, body].map(async (part) => (await part.boundingBox())!),
			);
			for (let index = 1; index < boxes.length; index++)
				expect(boxes[index].y, `part ${index} follows part ${index - 1}`).toBeGreaterThan(boxes[index - 1].y);
			expect(boxes[4].y).toBeLessThan(900 - 60);
			// One column: the notice is as wide as the body it stands above.
			expect(Math.abs(boxes[2].x - boxes[4].x)).toBeLessThan(24);
			expect(Math.abs(boxes[2].width - boxes[4].width)).toBeLessThan(48);
			await page.screenshot({ path: test.info().outputPath(`reader-notice-${design}.png`) });

			// Folded actions are not reachable until the notice is opened.
			await expect(notice(page).getByRole("button", { name: "Approve" })).toHaveCount(0);
			const why = notice(page).getByRole("button", { name: /^Why\?/ });
			await expect(why).toHaveAttribute("aria-expanded", "false");
			await why.click();
			await expect(why).toHaveAttribute("aria-expanded", "true");
			await expect(notice(page).getByRole("button", { name: "Unsubscribe" })).toBeVisible();
			await expect(notice(page).getByRole("button", { name: "Report phishing" })).toBeVisible();
			await expect(notice(page).getByRole("button", { name: "Mark as spam" })).toBeVisible();

			await images.getByRole("button", { name: "Show images" }).click();
			await expect(images).toHaveCount(0);

			await notice(page).getByRole("button", { name: "Approve" }).click();
			await expect(page.locator("[data-notice-item='screener']")).toHaveCount(0);

			// With the warning answered, the next most serious item takes its place.
			await notice(page).getByRole("button", { name: "Not phishing" }).click();
			await expect(notice(page)).toHaveAttribute("data-reader-notice", "sender");
			await expect(notice(page)).toHaveCount(1);
			await expect(notice(page)).toHaveAttribute("role", "status");
		} finally {
			await context?.close();
			await restore();
		}
	});
}
