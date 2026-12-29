import { expect, test, type APIRequestContext, type Browser, type Locator } from "@playwright/test";
import PostalMime from "postal-mime";
import { AUTO_READ_ACCOUNT_PASSWORD, createSignedInAccount } from "./support/auto-read";
import { PNG } from "./support/attachment-storage";
import { chooseWindowOption, dockedComposer } from "./support/composer";
import { STORAGE_STATE } from "./support/constants";
import {
	apiContext,
	confirmIdentity,
	deliverInbound,
	openMessage,
	setSendingSettings,
	suppressMailboxTour,
	uniqueToken,
} from "./support/helpers";
import { chooseOption } from "./support/select";
import { markKnownProvider } from "./support/send-as";
import { startFakeImap } from "../tests/support/fake-imap.mjs";
import { startFakeSmtp } from "../tests/support/fake-smtp.mjs";

// What goes with a message being written is either shown in its text or listed under it: a forwarded mail's pictures,
// a removed file, and a draft another app made. "Really sent" is read from a fake SMTP server behind a connected
// account.

const APP_PASSWORD = "fake-app-password";

const chip = (composer: Locator, filename: string) => composer.locator(`[data-compose-attachment="${filename}"]`);

async function removeFile(composer: Locator, filename: string) {
	// The cross on the chip.
	await composer.getByRole("button", { name: `Remove ${filename}` }).click();
	await expect(chip(composer, filename)).toHaveCount(0);
}

/** Waits until the picture with this text has loaded from the draft's own file. */
async function expectDrawn(scope: Locator, alt: string) {
	const picture = scope.getByRole("img", { name: alt });
	await expect(picture).toHaveAttribute("src", /^\/api\/messages\/[^/]+\/attachments\/[^/]+\?preview=1$/);
	await expect.poll(() => picture.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
}

async function connectSendAs(api: APIRequestContext, mailboxId: string, address: string, ports: [number, number]) {
	const response = await api.post("/api/external-accounts", {
		data: {
			address,
			label: address,
			displayName: "Pat Example",
			preset: "other",
			mailboxId,
			imap: { host: "127.0.0.1", port: ports[0], security: "starttls" },
			smtp: { host: "127.0.0.1", port: ports[1], security: "starttls" },
			password: APP_PASSWORD,
			kitePassword: AUTO_READ_ACCOUNT_PASSWORD,
		},
	});
	expect(response.status(), await response.text()).toBe(201);
	markKnownProvider(address);
}

/** A user of their own who sends through a fake SMTP server, so that what really goes out can be read. */
async function sender(browser: Browser) {
	const token = uniqueToken("cid");
	const address = `${token}@example.test`;
	const username = `cf${token.slice(-8)}`;
	const smtp = await startFakeSmtp({ users: { [address]: APP_PASSWORD } });
	const imap = await startFakeImap({ authPlain: true, users: { [address]: APP_PASSWORD }, folders: { INBOX: [] } });
	const admin = await apiContext(STORAGE_STATE);
	const user = await createSignedInAccount(admin, username);
	await setSendingSettings(user.api, { previewEnabled: false, undoSeconds: 0 });
	const context = await browser.newContext({ storageState: await user.api.storageState() });
	const page = await context.newPage();
	await suppressMailboxTour(page);
	await connectSendAs(user.api, user.mailboxId, address, [imap.port, smtp.port]);
	/** Pops the docked forward out, where the From address can be chosen, and addresses it. */
	const popOut = async (composer: Locator) => {
		await chooseWindowOption(composer, "Pop out composer");
		return page.locator('[data-compose-sheet="popup"]');
	};
	const send = async (popup: Locator) => {
		await chooseOption(popup.getByRole("combobox", { name: "From" }), { label: `${address} (via Fastmail)` });
		const to = popup.getByLabel("To", { exact: true });
		await to.fill("friend@e2e.test");
		await to.press("Enter");
		await popup.getByRole("button", { name: "Send", exact: true }).click();
	};
	const forward = async (subject: string) => {
		await page.goto("/inbox");
		await openMessage(page, subject);
		await page.getByRole("main").getByRole("button", { name: "Forward", exact: true }).first().click();
		return dockedComposer(page);
	};
	const close = async () => {
		await context.close();
		await Promise.all([smtp.close(), imap.close()]);
	};
	return { token, to: `${username}@example.com`, api: user.api, page, smtp, forward, popOut, send, close };
}

const picture = (filename: string, contentId: string) => ({
	filename,
	contentType: "image/png",
	content: PNG,
	disposition: "inline" as const,
	contentId,
});

async function sentMessage(smtp: { messages: { raw: Buffer }[] }, index: number) {
	await expect.poll(() => smtp.messages.length, { timeout: 30_000 }).toBe(index + 1);
	return PostalMime.parse(smtp.messages[index].raw);
}

test("a forward shows the pictures, lists every file, and sends what is left in its place", async ({ browser }) => {
	test.setTimeout(150_000);
	const { token, to, api, page, smtp, forward, popOut, send, close } = await sender(browser);
	try {
		const subject = `Floor plan ${token}`;
		await deliverInbound(api, {
			from: "Noor <noor@example.org>",
			to,
			subject,
			html: `<p>The plan:</p><img src="cid:plan@${token}" alt="Plan" width="40" height="40"><p>Noor</p><img src="cid:logo@${token}" alt="Logo" width="40" height="20">`,
			related: true,
			attachments: [
				picture("plan.png", `plan@${token}`),
				picture("logo.png", `logo@${token}`),
				{ filename: "notes.txt", contentType: "text/plain", content: Buffer.from("notes") },
			],
		});

		// A picture that is only in the folded quote is not fetched for its chip.
		const previews: string[] = [];
		page.on("request", (request) => {
			if (request.url().includes("?preview=1")) previews.push(request.url());
		});
		const composer = await forward(subject);
		for (const filename of ["plan.png", "logo.png", "notes.txt"]) await expect(chip(composer, filename)).toBeVisible();
		previews.length = 0;
		await expect(chip(composer, "plan.png").locator("img")).toHaveCount(0);
		expect(previews).toEqual([]);
		await composer.getByRole("button", { name: "Show quoted text" }).click();
		await expectDrawn(composer, "Plan");
		await expectDrawn(composer, "Logo");

		await removeFile(composer, "logo.png");
		await expect(composer.getByRole("img", { name: "Logo" })).toHaveCount(0);
		await expectDrawn(composer, "Plan");

		// Popped out, the saved draft opens the same way again.
		const popup = await popOut(composer);
		await popup.getByRole("button", { name: "Show quoted text" }).click();
		await expectDrawn(popup, "Plan");
		await expect(popup.getByRole("img", { name: "Logo" })).toHaveCount(0);
		await expect(chip(popup, "logo.png")).toHaveCount(0);
		await send(popup);

		const sent = await sentMessage(smtp, 0);
		expect(smtp.messages[0].raw.toString("latin1")).toContain("multipart/related");
		expect(sent.html).toContain(`src="cid:plan@${token}"`);
		expect(sent.html).not.toContain(`cid:logo@${token}`);
		expect(
			sent.attachments
				.map(({ filename, disposition, contentId }) => ({ filename, disposition, contentId: contentId ?? null }))
				.sort((a, b) => String(a.filename).localeCompare(String(b.filename))),
		).toEqual([
			{ filename: "notes.txt", disposition: "attachment", contentId: null },
			{ filename: "plan.png", disposition: "inline", contentId: `<plan@${token}>` },
		]);
	} finally {
		await close();
	}
});

test("a picture no file answers is neither shown as an empty box nor sent", async ({ browser }) => {
	test.setTimeout(150_000);
	const { token, to, api, smtp, forward, popOut, send, close } = await sender(browser);
	try {
		// A reply that quotes a picture without carrying its file looks like this.
		const orphaned = `Orphan ${token}`;
		await deliverInbound(api, {
			from: "Noor <noor@example.org>",
			to,
			subject: orphaned,
			html: '<p>As you wrote:</p><img src="cid:orphan@gone" alt="Orphan">',
		});
		const composer = await forward(orphaned);
		await composer.getByRole("button", { name: "Show quoted text" }).click();
		await expect(composer.getByText("As you wrote:")).toBeVisible();
		await expect(composer.locator('img[alt="Orphan"]')).toBeHidden();
		await send(await popOut(composer));
		const first = await sentMessage(smtp, 0);
		expect(first.html).toContain("As you wrote:");
		expect(first.html).not.toContain("<img");
		expect(first.attachments).toEqual([]);
	} finally {
		await close();
	}
});

test("Send waits for a removal on its way, takes no input meanwhile, and gives up on a failed one", async ({
	browser,
}) => {
	test.setTimeout(150_000);
	const { token, to, api, page, smtp, forward, popOut, send, close } = await sender(browser);
	try {
		const racing = `Racing ${token}`;
		await deliverInbound(api, {
			from: "Noor <noor@example.org>",
			to,
			subject: racing,
			html: `<p>Our logo:</p><img src="cid:logo@${token}" alt="Logo" width="40" height="20">`,
			related: true,
			attachments: [picture("logo.png", `logo@${token}`)],
		});
		const popup = await popOut(await forward(racing));
		await expect(chip(popup, "logo.png")).toBeVisible();

		// The removal is held before it reaches the server; `answer` is what then happens to it.
		let release = () => {};
		let answer: "none" | "fails" | "gone" = "none";
		let held = Promise.resolve();
		await page.route(/\/api\/drafts\/[^/]+\/attachments\/[^/]+$/, async (route) => {
			if (route.request().method() !== "DELETE") return route.fallback();
			await held;
			if (answer === "fails") return route.fulfill({ status: 500, json: { error: "no" } });
			// Removed elsewhere first, so the server answers that there is no such file.
			await api.delete(new URL(route.request().url()).pathname);
			await route.fallback();
		});
		let sends = 0;
		page.on("request", (request) => {
			if (new URL(request.url()).pathname === "/api/send") sends += 1;
		});
		const removeAndSend = async (press: () => Promise<void>) => {
			held = new Promise<void>((resolve) => (release = resolve));
			await popup.getByRole("button", { name: "Remove logo.png" }).click();
			await press();
			// Nothing leaves while the file may still be on the message, and nothing typed now could be left behind.
			await expect(popup).toHaveAttribute("inert", "");
			// Nor are they shortcuts on the mail behind: the "a" of "late" would ask to reply to all.
			await page.keyboard.type("Too late");
			await page.waitForTimeout(1_500);
			await expect(page.getByRole("alertdialog")).toHaveCount(0);
			expect(sends).toBe(0);
		};
		const refused = async () => {
			await expect(popup).not.toHaveAttribute("inert");
			await expect(popup.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
			await expect(chip(popup, "logo.png")).toBeVisible();
			await expect(popup.getByText("Too late")).toHaveCount(0);
			expect(sends).toBe(0);
		};
		const failed = page.getByText("Could not remove attachment");

		// Never answered: the wait has an end.
		await removeAndSend(() => send(popup));
		await expect(failed).toBeVisible({ timeout: 20_000 });
		await refused();
		await expect(failed).toBeHidden({ timeout: 20_000 });

		// Already addressed from here on.
		const press = () => popup.getByRole("button", { name: "Send", exact: true }).click();
		answer = "fails";
		await removeAndSend(press);
		release();
		await expect(failed).toBeVisible();
		await refused();

		answer = "gone";
		await removeAndSend(press);
		release();
		const sent = await sentMessage(smtp, 0);
		expect(sent.html).toContain("Our logo:");
		expect(sent.html).not.toContain("<img");
		expect(sent.attachments).toEqual([]);
	} finally {
		await close();
	}
});

/** A draft as a mail app saves one over JMAP: a picture in its HTML, named by `reference`. */
async function draftFromAnotherApp(
	api: APIRequestContext,
	token: string,
	subject: string,
	{ localPart = "support", reference = `room@${token}`, after = "" } = {},
): Promise<string> {
	await confirmIdentity(api);
	const { mailboxes } = (await (await api.get("/api/mailboxes")).json()) as {
		mailboxes: { id: string; localPart: string; hostname: string }[];
	};
	const mailbox = mailboxes.find((item) => item.localPart === localPart);
	expect(mailbox).toBeDefined();
	const made = await api.post("/api/api-keys", {
		data: { name: `draft ${token}`, scopes: ["jmap"], mailboxIds: [mailbox!.id] },
	});
	const { key } = (await made.json()) as { key: string };
	const headers = { Authorization: `Bearer ${key}` };
	const session = (await (await api.get("/jmap/session", { headers })).json()) as {
		primaryAccounts: Record<string, string>;
	};
	const accountId = session.primaryAccounts["urn:ietf:params:jmap:mail"];
	const call = async <Result>(name: string, args: Record<string, unknown>) => {
		const response = await api.post("/jmap/api", {
			headers,
			data: {
				using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
				methodCalls: [[name, { accountId, ...args }, "c"]],
			},
		});
		return ((await response.json()) as { methodResponses: [string, Result, string][] }).methodResponses[0][1];
	};
	const boxes = await call<{ list: { id: string; role: string | null }[] }>("Mailbox/get", { ids: null });
	const drafts = boxes.list.find((box) => box.role === "drafts")!;
	const uploaded = await api.post(`/jmap/upload/${accountId}`, {
		headers: { ...headers, "Content-Type": "image/png" },
		data: PNG,
	});
	const { blobId } = (await uploaded.json()) as { blobId: string };
	const set = await call<{ created?: { draft: { id: string } }; notCreated?: unknown }>("Email/set", {
		create: {
			draft: {
				mailboxIds: { [drafts.id]: true },
				keywords: { $draft: true },
				from: [{ email: `${localPart}@example.com` }],
				to: [{ email: "noor@example.org" }],
				subject,
				bodyStructure: {
					type: "multipart/related",
					subParts: [
						{ type: "text/html", partId: "1" },
						{ type: "image/png", blobId, cid: `room@${token}`, name: "room.png", disposition: "inline" },
					],
				},
				bodyValues: {
					"1": {
						value: `<div>The room:</div><div><img src="cid:${reference}" alt="Room" width="40" height="40"></div>${after}`,
					},
				},
			},
		},
	});
	expect(set.notCreated ?? {}).toEqual({});
	return set.created!.draft.id;
}

test("a draft from another app shows its picture, which is listed once it is deleted from the text", async ({
	page,
}) => {
	const token = uniqueToken("cid");
	const api = await apiContext(STORAGE_STATE);
	const id = await draftFromAnotherApp(api, token, `Room ${token}`);
	await suppressMailboxTour(page);
	await page.goto(`/drafts/${id}`);
	const composer = page.locator("[data-compose-sheet]").first();
	const body = composer.getByRole("textbox", { name: "Message body" });
	await expectDrawn(body, "Room");
	await expect(chip(composer, "room.png")).toHaveCount(0);

	// The last chip going leaves no list, though the picture stays stored with the draft: Attach takes the focus.
	await composer
		.locator('input[type="file"]')
		.setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") });
	await expect(chip(composer, "notes.txt")).toHaveAttribute("data-compose-attachment-state", "saved");
	await removeFile(composer, "notes.txt");
	await expect(composer.getByRole("button", { name: "Attach files" })).toBeFocused();

	const deletePicture = async () => {
		await body.focus();
		await body.getByRole("img", { name: "Room" }).evaluate((image) => {
			const range = document.createRange();
			range.selectNode(image);
			window.getSelection()?.removeAllRanges();
			window.getSelection()?.addRange(range);
		});
		await page.keyboard.press("Delete");
	};
	await deletePicture();
	await expect(chip(composer, "room.png")).toBeVisible();
	await page.keyboard.press("ControlOrMeta+z");
	await expectDrawn(body, "Room");
	await expect(chip(composer, "room.png")).toHaveCount(0);

	// Removed for good: the picture cannot be undone back into the text, and the saved draft no longer names it.
	await deletePicture();
	await removeFile(composer, "room.png");
	await body.press("ControlOrMeta+z");
	await expect(body.getByRole("img", { name: "Room" })).toHaveCount(0);
	await expect
		.poll(async () => {
			const { draft } = (await (await api.get(`/api/drafts/${id}`)).json()) as {
				draft: { htmlBody: string; attachments: unknown[] };
			};
			return [draft.htmlBody.includes("cid:"), draft.attachments.length];
		})
		.toEqual([false, 0]);
});

test("a second spelling of a picture stays after delete, save and undo while its file is still named", async ({
	page,
}) => {
	const token = uniqueToken("cid");
	const api = await apiContext(STORAGE_STATE);
	const id = await draftFromAnotherApp(api, token, `Twice ${token}`, {
		after: `<div><img src="cid:ROOM@${token}" alt="Again" width="40" height="40"></div><div>Noor</div>`,
	});
	await suppressMailboxTour(page);
	await page.goto(`/drafts/${id}`);
	const composer = page.locator("[data-compose-sheet]").first();
	const body = composer.getByRole("textbox", { name: "Message body" });
	const storedHtml = async () => {
		const answer = (await (await api.get(`/api/drafts/${id}`)).json()) as { draft: { htmlBody: string | null } };
		return answer.draft.htmlBody ?? "";
	};
	await expectDrawn(body, "Room");
	await body.press("ControlOrMeta+a");
	await body.press("Delete");
	await expect.poll(storedHtml).not.toContain("cid:");
	await body.press("ControlOrMeta+z");
	await expect.poll(storedHtml).toContain(`src="cid:room@${token}"`);
	await expect.poll(storedHtml).toContain(`src="cid:ROOM@${token}"`);
});

test("a draft from another app keeps a picture it names in capitals, through save, delete, undo and Send", async ({
	browser,
}) => {
	test.setTimeout(150_000);
	const { token, to, api, page, smtp, send, close } = await sender(browser);
	try {
		const reference = `ROOM@${token}`;
		const id = await draftFromAnotherApp(api, token, `Capitals ${token}`, {
			localPart: to.split("@")[0],
			reference,
			// A picture that is not drawn has no size: with text after it, Select all reaches past it.
			after: "<div>Noor</div>",
		});
		const saved = page.waitForResponse(
			(response) => response.request().method() === "PATCH" && response.url().endsWith(`/api/drafts/${id}`),
		);
		await page.goto(`/drafts/${id}`);
		// The composer saves what it opened, untouched.
		expect((await saved).status()).toBe(200);
		const { draft } = (await (await api.get(`/api/drafts/${id}`)).json()) as { draft: { htmlBody: string } };
		expect(draft.htmlBody).toContain(`src="cid:${reference}"`);

		const composer = page.locator("[data-compose-sheet]").first();
		// The lookup does not follow the capitals, so the file is listed as well.
		await expect(chip(composer, "room.png")).toBeVisible();

		// Deleted, saved without it, and brought back: a reference Kite cannot match may still mean the file.
		const body = composer.getByRole("textbox", { name: "Message body" });
		const storedHtml = async () => {
			const answer = (await (await api.get(`/api/drafts/${id}`)).json()) as { draft: { htmlBody: string | null } };
			return answer.draft.htmlBody ?? "";
		};
		await body.press("ControlOrMeta+a");
		await body.press("Delete");
		await expect.poll(storedHtml).not.toContain("cid:");
		await body.press("ControlOrMeta+z");
		await expect.poll(storedHtml).toContain(`src="cid:${reference}"`);

		await send(composer);
		const sent = await sentMessage(smtp, 0);
		expect(sent.html).toContain(`src="cid:${reference}"`);
		expect(
			sent.attachments.map(({ filename, disposition, contentId }) => ({ filename, disposition, contentId })),
		).toEqual([{ filename: "room.png", disposition: "inline", contentId: `<room@${token}>` }]);
	} finally {
		await close();
	}
});
