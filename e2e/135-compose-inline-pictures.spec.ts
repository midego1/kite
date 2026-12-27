import { expect, test, type APIRequestContext, type Locator } from "@playwright/test";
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

test("a forward shows the pictures, lists every file, and sends what is left in its place", async ({ browser }) => {
	test.setTimeout(150_000);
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
	try {
		await connectSendAs(user.api, user.mailboxId, address, [imap.port, smtp.port]);
		const subject = `Floor plan ${token}`;
		const picture = (filename: string, contentId: string) => ({
			filename,
			contentType: "image/png",
			content: PNG,
			disposition: "inline" as const,
			contentId,
		});
		await deliverInbound(user.api, {
			from: "Noor <noor@example.org>",
			to: `${username}@example.com`,
			subject,
			html: `<p>The plan:</p><img src="cid:plan@${token}" alt="Plan" width="40" height="40"><p>Noor</p><img src="cid:logo@${token}" alt="Logo" width="40" height="20">`,
			related: true,
			attachments: [
				picture("plan.png", `plan@${token}`),
				picture("logo.png", `logo@${token}`),
				{ filename: "notes.txt", contentType: "text/plain", content: Buffer.from("notes") },
			],
		});

		await page.goto("/inbox");
		await openMessage(page, subject);
		await page.getByRole("main").getByRole("button", { name: "Forward", exact: true }).first().click();
		const composer = dockedComposer(page);
		for (const filename of ["plan.png", "logo.png", "notes.txt"]) await expect(chip(composer, filename)).toBeVisible();
		await composer.getByRole("button", { name: "Show quoted text" }).click();
		await expectDrawn(composer, "Plan");
		await expectDrawn(composer, "Logo");

		await removeFile(composer, "logo.png");
		await expect(composer.getByRole("img", { name: "Logo" })).toHaveCount(0);
		await expectDrawn(composer, "Plan");

		// Popped out, the saved draft opens the same way again; only there can the From address be chosen.
		await chooseWindowOption(composer, "Pop out composer");
		const popup = page.locator('[data-compose-sheet="popup"]');
		await popup.getByRole("button", { name: "Show quoted text" }).click();
		await expectDrawn(popup, "Plan");
		await expect(popup.getByRole("img", { name: "Logo" })).toHaveCount(0);
		await expect(chip(popup, "logo.png")).toHaveCount(0);
		await chooseOption(popup.getByRole("combobox", { name: "From" }), { label: `${address} (via Fastmail)` });
		const to = popup.getByLabel("To", { exact: true });
		await to.fill("friend@e2e.test");
		await to.press("Enter");
		await popup.getByRole("button", { name: "Send", exact: true }).click();

		await expect.poll(() => smtp.messages.length, { timeout: 30_000 }).toBe(1);
		const raw = smtp.messages[0].raw.toString("latin1");
		expect(raw).toContain("multipart/related");
		const sent = await PostalMime.parse(smtp.messages[0].raw);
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
		await context.close();
		await Promise.all([smtp.close(), imap.close()]);
	}
});

/** A draft as a mail app saves one over JMAP: a picture in its HTML, named by Content-ID. */
async function draftFromAnotherApp(api: APIRequestContext, token: string, subject: string): Promise<string> {
	await confirmIdentity(api);
	const { mailboxes } = (await (await api.get("/api/mailboxes")).json()) as {
		mailboxes: { id: string; localPart: string; hostname: string }[];
	};
	const mailbox = mailboxes.find((item) => item.localPart === "support");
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
				from: [{ email: "support@example.com" }],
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
						value: `<div>The room:</div><div><img src="cid:room@${token}" alt="Room" width="40" height="40"></div>`,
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
