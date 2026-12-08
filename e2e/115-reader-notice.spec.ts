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
import {
	apiContext,
	deliverInbound,
	postInbound,
	suppressMailboxTour,
	uniqueToken,
	waitForMessage,
	waitForStartupScreen,
} from "./support/helpers";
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
			// A failed SPF check alone is a caution, not danger.
			await expect(notice(page)).toHaveAttribute("data-notice-tone", "caution");
		} finally {
			await context?.close();
			await restore();
		}
	});
}

/** Whether any of a thing's own colours reads as red: its text, its fill or its border. Amber and coral do not. */
const looksRed = (element: Element) => {
	const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
	const red = (colour: string) => {
		canvas.clearRect(0, 0, 1, 1);
		canvas.fillStyle = colour;
		canvas.fillRect(0, 0, 1, 1);
		const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
		const high = Math.max(r, g, b);
		const low = Math.min(r, g, b);
		if (a < 128 || high !== r || high - low < 80) return false;
		const hue = (60 * (g - b)) / (high - low);
		return hue > -20 && hue < 12;
	};
	const style = getComputedStyle(element);
	return (
		red(style.color) || red(style.backgroundColor) || (style.borderTopWidth !== "0px" && red(style.borderTopColor))
	);
};

test("one notice and no red button on a phone, in the dark and right to left", async ({ browser }) => {
	test.setTimeout(240_000);
	const restore = await useFakeProvider(api, fake);
	try {
		const { account, message, subject, address } = await loudMessage("rnv");
		const storageState = await account.api.storageState();
		const looks = [
			{ name: "phone", width: 390, height: 844, theme: "light", language: "en" },
			{ name: "dark", width: 1440, height: 900, theme: "dark", language: "en" },
			{ name: "arabic", width: 1440, height: 900, theme: "light", language: "ar" },
		];
		for (const design of ["classic", "glass"]) {
			for (const look of looks) {
				const label = `${design} ${look.name}`;
				const context = await browser.newContext({
					baseURL: BASE_URL,
					storageState,
					viewport: { width: look.width, height: look.height },
				});
				try {
					const page = await context.newPage();
					await suppressMailboxTour(page);
					await selectMailbox(page, account.mailboxId);
					await page.addInitScript(
						(stored) => {
							for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value);
						},
						{
							"kite-session-user": account.id,
							"kite-layout-sync": "off",
							"kite-inbox-design": design,
							"kite-theme": look.theme,
							"kite-interface-language": look.language,
						},
					);
					await page.goto(`/inbox/${message.id}`);
					const rtl = look.language === "ar";
					await expect(page.locator("html"), label).toHaveAttribute("dir", rtl ? "rtl" : "ltr");
					if (look.theme === "dark") await expect(page.locator("html"), label).toHaveClass(/\bdark\b/);
					await expect(notice(page), label).toHaveAttribute("data-reader-notice", "phishing");
					await expect(notice(page), label).toHaveCount(1);
					if (rtl) await expect(notice(page), label).not.toContainText("This message looks like phishing");

					const article = page.locator(`article[data-message-id="${message.id}"]`);
					const body = article.locator("iframe");
					await expect(body, label).toBeVisible();
					await waitForStartupScreen(page);
					const parts = [
						page.getByRole("heading", { level: 1, name: subject }),
						article.getByText(address).first(),
						notice(page),
						body,
					];
					const boxes = await Promise.all(parts.map(async (part) => (await part.boundingBox())!));
					for (let index = 1; index < boxes.length; index++)
						expect(boxes[index].y, `${label}: part ${index}`).toBeGreaterThan(boxes[index - 1].y);
					// Nothing of the notice leaves the window.
					expect(boxes[2].x, label).toBeGreaterThanOrEqual(0);
					expect(boxes[2].x + boxes[2].width, label).toBeLessThanOrEqual(look.width);

					await notice(page).locator(".reader-notice-why").click();
					await expect(notice(page).locator(".reader-notice-why"), label).toHaveAttribute("aria-expanded", "true");
					// The notice's own words are the one red accent, which also shows that the check can see red.
					expect(await notice(page).locator("strong").first().evaluate(looksRed), label).toBe(true);
					const buttons = page.locator("[data-reader-scroll] button:visible");
					expect(await buttons.count(), label).toBeGreaterThan(3);
					for (const button of await buttons.all())
						expect(await button.evaluate(looksRed), `${label}: ${await button.textContent()}`).toBe(false);
					await page.screenshot({ path: test.info().outputPath(`reader-${design}-${look.name}.png`) });
				} finally {
					await context.close();
				}
			}
		}
	} finally {
		await restore();
	}
});

test("opening a conversation again draws it whole, without moving or asking twice", async ({ browser }) => {
	const token = uniqueToken("again");
	const username = `rnc${uniqueToken("")}`;
	const account = await createSignedInAccount(api, username);
	const to = `${username}@${DOMAIN}`;
	const from = `Alex <alex@${token}.invalid>`;
	const subject = `Roof repair ${token}`;
	const ids: string[] = [];
	for (let index = 1; index <= 3; index++) {
		await deliverInbound(account.api, {
			from,
			to,
			subject: index === 1 ? subject : `Re: ${subject}`,
			text: `Part ${index} of the conversation.`,
			messageId: `<${token}-${index}@${token}.invalid>`,
			headers: ids.length ? { "In-Reply-To": ids.at(-1)!, References: ids.join(" ") } : undefined,
		});
		ids.push(`<${token}-${index}@${token}.invalid>`);
	}
	const otherSubject = `Something else ${token}`;
	await deliverInbound(account.api, { from, to, subject: otherSubject, text: "Unrelated." });

	const context = await browser.newContext({
		baseURL: BASE_URL,
		storageState: await account.api.storageState(),
		viewport: { width: 1440, height: 900 },
	});
	try {
		const page = await context.newPage();
		await suppressMailboxTour(page);
		await selectMailbox(page, account.mailboxId);
		await page.addInitScript((id) => {
			localStorage.setItem("kite-session-user", id);
			localStorage.setItem("kite-layout-sync", "off");
			// Older messages first: they stand above the open one.
			localStorage.setItem("kite-latest-messages-first", "off");
		}, account.id);
		await page.goto("/inbox");
		await waitForStartupScreen(page);
		const rows = page.locator("[data-message-row]");
		const conversationRow = rows.filter({ hasText: subject }).first().getByRole("link").first();
		const earlier = page.getByRole("region", { name: "Earlier messages in this conversation" });
		const overview = page.locator(".reader-overview");

		await conversationRow.click();
		await expect(earlier).toBeVisible();
		const opened = page.url().split("/").pop()!;
		await rows.filter({ hasText: otherSubject }).first().getByRole("link").first().click();
		await expect(page.getByRole("heading", { level: 1, name: otherSubject })).toBeVisible();
		await expect(earlier).toHaveCount(0);

		// Opened again, with the server's answer held back: what shows now must be what stays.
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		await page.route(`**/api/messages/${opened}/thread*`, async (route) => {
			await held;
			await route.continue();
		});
		const suggestionRequests: string[] = [];
		page.on("request", (request) => {
			const url = request.url();
			if (url.includes("/api/agent/suggestions?") && url.includes("threadId=")) suggestionRequests.push(url);
		});
		await conversationRow.click();
		await expect(earlier).toBeVisible();
		const article = page.locator(`article[data-message-id="${opened}"]`);
		await expect(article).toBeVisible();
		await expect.poll(() => suggestionRequests.length).toBeGreaterThan(0);
		await page.waitForLoadState("networkidle").catch(() => {});
		const top = async () => ({
			article: (await article.boundingBox())!.y,
			overview: await overview.evaluate((element) => element.getBoundingClientRect().top),
		});
		const before = await top();
		await overview.evaluate((element) => element.setAttribute("data-probe", "kept"));

		const answered = page.waitForResponse((response) => response.url().includes(`/api/messages/${opened}/thread`));
		release();
		await answered;
		await page.waitForTimeout(1_000);
		expect(await top()).toEqual(before);
		// The same element: it did not move to another place in the page and start over.
		await expect(overview).toHaveAttribute("data-probe", "kept");
		expect(suggestionRequests.length).toBe(new Set(suggestionRequests).size);
	} finally {
		await context.close();
	}
});
