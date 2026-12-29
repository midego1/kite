import { expect, test } from "@playwright/test";
import { STORAGE_STATE, SUPPORT_ADDRESS } from "./support/constants";
import { apiContext, uniqueToken, waitForMessage } from "./support/helpers";
import { startFakeImap } from "../tests/support/fake-imap.mjs";

// Imported HTML over 16 KB is kept in the Mail store, not D1 (src/lib/email/bodies.ts). The reader, the thread and
// search must not notice: tests/message-bodies.test.mjs compares every reader with an inline copy.

function largeHtmlMessage(token: string, { textPart, bodyWord }: { textPart: boolean; bodyWord: string }) {
	const html = [
		`<div><p>Hello from ${token}.</p>`,
		`<p><b>Offloaded paragraph ${token}</b> mentions ${bodyWord}.</p>`,
		`<p>${"The quarterly figures follow in the table below. ".repeat(500)}</p>`,
		"<p>Kind regards, Sam</p></div>",
	].join("");
	const headers = [
		"From: Sam <sam@example.org>",
		"To: user@example.test",
		`Subject: ${token} large newsletter`,
		`Message-ID: <${token}@example.org>`,
		"Date: Tue, 27 Oct 2026 10:00:00 +0000",
		"MIME-Version: 1.0",
	];
	const body = textPart
		? [
				'Content-Type: multipart/alternative; boundary="part"',
				"",
				"--part",
				"Content-Type: text/plain; charset=utf-8",
				"",
				`Hello from ${token}, in plain text.`,
				"--part",
				"Content-Type: text/html; charset=utf-8",
				"",
				html,
				"--part--",
			]
		: ["Content-Type: text/html; charset=utf-8", "", html];
	return [...headers, ...body, ""].join("\r\n");
}

test("a large imported HTML message is shown, threaded and found like any other", async ({ page }) => {
	test.setTimeout(120_000);
	const multipart = uniqueToken("offloadmulti");
	const htmlOnly = uniqueToken("offloadhtml");
	const bodyWord = uniqueToken("bodyword");
	const fake = await startFakeImap({
		authPlain: true,
		folders: {
			INBOX: [
				largeHtmlMessage(multipart, { textPart: true, bodyWord: uniqueToken("unused") }),
				largeHtmlMessage(htmlOnly, { textPart: false, bodyWord }),
			],
		},
	});
	const api = await apiContext(STORAGE_STATE);
	try {
		const { mailboxes } = (await (await api.get("/api/mailboxes")).json()) as { mailboxes: { id: string }[] };
		const imported = await api.post("/api/import/imap", {
			data: {
				host: fake.host,
				port: fake.port,
				secure: false,
				username: "user@example.test",
				password: "app-password",
				mailboxId: mailboxes[0].id,
				folder: "INBOX",
				destination: "system:inbox",
				limit: 10,
			},
		});
		expect(imported.status(), await imported.text()).toBe(200);
		expect(await imported.json()).toMatchObject({ imported: 2 });

		for (const token of [multipart, htmlOnly]) {
			const message = await waitForMessage(api, `${token} large newsletter`);
			const detail = (await (await api.get(`/api/messages/${message.id}`)).json()) as {
				body: { htmlBody: string | null; textBody: string | null };
			};
			expect(detail.body.htmlBody).toContain(`Offloaded paragraph ${token}`);
			// Without a text part the message reads as it was imported: HTML only.
			expect(detail.body.textBody?.trim() ?? null).toBe(
				token === multipart ? `Hello from ${token}, in plain text.` : null,
			);
			const thread = (await (await api.get(`/api/messages/${message.id}/thread`)).json()) as {
				messages: { id: string; htmlBody: string | null }[];
			};
			expect(thread.messages.find((entry) => entry.id === message.id)?.htmlBody).toContain(
				`Offloaded paragraph ${token}`,
			);

			await page.goto(`/inbox/${message.id}`);
			const body = page.frameLocator('iframe[title="Message body"]');
			await expect(body.locator("b", { hasText: `Offloaded paragraph ${token}` })).toBeVisible();
		}

		// Search reads the text the row keeps; for the HTML-only message that is the text of its HTML.
		const found = (await (
			await api.get(`/api/messages?${new URLSearchParams({ q: bodyWord, limit: "5" })}`)
		).json()) as {
			messages: { subject: string | null; snippet: string | null }[];
		};
		expect(found.messages.map((message) => message.subject)).toEqual([`${htmlOnly} large newsletter`]);
		expect(found.messages[0].snippet).toContain(`Hello from ${htmlOnly}`);
	} finally {
		await api.dispose();
		await fake.close();
	}
});

/** A draft as another mail app writes one, too large for its HTML to stay in D1. */
function largeDraft(token: string) {
	return [
		`From: Support <${SUPPORT_ADDRESS}>`,
		"To: Sam <sam@example.org>",
		`Subject: ${token} large draft`,
		`Message-ID: <${token}@example.org>`,
		"Date: Tue, 27 Oct 2026 10:00:00 +0000",
		"MIME-Version: 1.0",
		"Content-Type: text/html; charset=utf-8",
		"",
		`<p><b>Bold words ${token}</b></p><p>${"One more line of the plan. ".repeat(900)}</p><p>Last line</p>`,
		"",
	].join("\r\n");
}

test("a large imported draft opens in the composer with its formatting and keeps it when saved", async ({ page }) => {
	test.setTimeout(120_000);
	const token = uniqueToken("offloaddraft");
	const fake = await startFakeImap({ authPlain: true, folders: { INBOX: [largeDraft(token)] } });
	const api = await apiContext(STORAGE_STATE);
	let draftId: string | undefined;
	const stored = async () =>
		((await (await api.get(`/api/drafts/${draftId}`)).json()) as { draft: { htmlBody: string | null } }).draft.htmlBody;
	try {
		const { mailboxes } = (await (await api.get("/api/mailboxes")).json()) as {
			mailboxes: { id: string; localPart: string; hostname: string }[];
		};
		const support = mailboxes.find((mailbox) => `${mailbox.localPart}@${mailbox.hostname}` === SUPPORT_ADDRESS);
		const imported = await api.post("/api/import/imap", {
			data: {
				host: fake.host,
				port: fake.port,
				secure: false,
				username: "user@example.test",
				password: "app-password",
				mailboxId: support?.id,
				folder: "INBOX",
				destination: "system:drafts",
				limit: 10,
			},
		});
		expect(imported.status(), await imported.text()).toBe(200);
		const { drafts } = (await (await api.get("/api/drafts")).json()) as {
			drafts: { id: string; subject: string | null; htmlBody: string | null }[];
		};
		const draft = drafts.find(({ subject }) => subject === `${token} large draft`);
		expect(draft, "the draft was imported").toBeDefined();
		expect(draft?.htmlBody, "its HTML is outside the database").toBeNull();
		draftId = draft?.id;

		// While its HTML cannot be read the composer says so, and nothing is saved over the draft.
		const saves: string[] = [];
		page.on("request", (request) => {
			if (request.method() === "PATCH" && new URL(request.url()).pathname === `/api/drafts/${draftId}`)
				saves.push(request.url());
		});
		const unavailable = "The mail storage cannot be reached right now. Try again in a moment.";
		await page.route(`**/api/drafts/${draftId}`, (route) =>
			route.fulfill({ status: 503, json: { error: unavailable, code: "BODY_UNAVAILABLE" } }),
		);
		await page.goto(`/drafts/${draftId}`);
		const notLoaded = page.getByRole("alert").filter({ hasText: unavailable });
		const subject = page.getByLabel("Subject");
		const editor = page.getByRole("textbox", { name: "Message body" });
		await expect(notLoaded).toBeVisible();
		// Longer than a passing notice stays: the message is still there, and nothing can be typed in its place.
		await page.waitForTimeout(4_000);
		await expect(notLoaded).toBeVisible();
		await expect(subject).toBeDisabled();
		// The keyboard stays with the composer: no key is a mail shortcut on the button, nor once it is gone.
		await notLoaded.getByRole("button", { name: "Try again" }).focus();
		await page.keyboard.press("Shift+?");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await page.keyboard.press("Enter");
		await expect(page.locator("form[data-compose-sheet]")).toBeFocused();
		await expect(notLoaded).toBeVisible();
		await page.unroute(`**/api/drafts/${draftId}`);
		await notLoaded.getByRole("button", { name: "Try again" }).click();
		await expect(subject).toHaveValue(`${token} large draft`);
		await expect(notLoaded).toHaveCount(0);
		await expect(editor.locator("b, strong").filter({ hasText: `Bold words ${token}` })).toBeVisible();
		expect(saves).toEqual([]);

		await editor.getByText("Last line").click();
		await page.keyboard.press("End");
		await page.keyboard.type(" and one typed in Kite");
		await expect.poll(stored, { timeout: 30_000 }).toContain("and one typed in Kite");
		expect(await stored()).toMatch(new RegExp(`<(b|strong)[^>]*>Bold words ${token}`));

		// A draft over the size a save may have: said for as long as it holds, and gone with the save that works.
		await page.route(`**/api/drafts/${draftId}`, (route) =>
			route.request().method() === "PATCH"
				? route.fulfill({ status: 413, json: { error: "Invalid draft request" } })
				: route.fallback(),
		);
		const tooLarge = page.getByRole("alert").filter({ hasText: "This draft is too large to save" });
		await page.keyboard.type(", and more");
		await expect(tooLarge).toBeVisible();
		await expect(page.getByText("Draft saved", { exact: true })).toHaveCount(0);
		await page.waitForTimeout(4_000);
		await page.keyboard.type(", and yet more");
		await expect(tooLarge).toBeVisible();
		await page.unroute(`**/api/drafts/${draftId}`);
		await page.keyboard.type(", and the last of it");
		await expect(tooLarge).toHaveCount(0);
		expect(await stored()).toContain("and the last of it");
	} finally {
		if (draftId) await api.delete(`/api/drafts/${draftId}`);
		await api.dispose();
		await fake.close();
	}
});
