import { expect, test, type APIRequestContext } from "@playwright/test";
import { STORAGE_STATE, SUPPORT_ADDRESS } from "./support/constants";
import { apiContext, deliverInbound, setSendingSettings, uniqueToken } from "./support/helpers";

// A hard bounce puts the address on the sender's list (upstream Mailflare #376): the composer marks the address on
// its chip and asks once before sending to it, the server refuses a send that was not confirmed, and Settings,
// Bounced addresses, takes it off again.

type Suppression = { id: string; address: string; reason: string };

async function json<T>(response: Awaited<ReturnType<APIRequestContext["get"]>>): Promise<T> {
	expect(response.ok(), `${response.url()} -> ${response.status()} ${await response.text()}`).toBe(true);
	return (await response.json()) as T;
}

async function supportMailboxId(api: APIRequestContext): Promise<string> {
	const { mailboxes } = await json<{ mailboxes: { id: string; localPart: string; hostname: string }[] }>(
		await api.get("/api/mailboxes"),
	);
	return mailboxes.find((mailbox) => `${mailbox.localPart}@${mailbox.hostname}` === SUPPORT_ADDRESS)!.id;
}

async function listed(api: APIRequestContext): Promise<Suppression[]> {
	return (await json<{ suppressions: Suppression[] }>(await api.get("/api/suppressions"))).suppressions;
}

/** Sends a message and answers the Message-ID it went out with, which a fresh send's thread is keyed by. */
async function sendTo(api: APIRequestContext, mailboxId: string, to: string, subject: string): Promise<string> {
	const { messageId } = await json<{ messageId: string }>(
		await api.post("/api/send", { data: { from: SUPPORT_ADDRESS, to, subject, text: "Hello", mailboxId } }),
	);
	let threadId = "";
	await expect
		.poll(async () => {
			const { message } = await json<{ message: { status: string; threadId: string | null } }>(
				await api.get(`/api/messages/${messageId}`),
			);
			threadId = message.threadId ?? "";
			return message.status === "sent" && threadId !== messageId ? "sent" : message.status;
		})
		.toBe("sent");
	return threadId;
}

/** A bounce report as mail servers write it (RFC 3464), returning the original's headers. */
function bounceReport(subject: string, recipient: string, originalId: string): string {
	return [
		"From: Mail Delivery System <mailer-daemon@outside.test>",
		`To: ${SUPPORT_ADDRESS}`,
		`Subject: ${subject}`,
		`Message-ID: <${uniqueToken("dsn")}@outside.test>`,
		`Date: ${new Date().toUTCString()}`,
		"MIME-Version: 1.0",
		'Content-Type: multipart/report; report-type=delivery-status; boundary="report"',
		"",
		"--report",
		"Content-Type: text/plain",
		"",
		"Your message could not be delivered.",
		"",
		"--report",
		"Content-Type: message/delivery-status",
		"",
		"Reporting-MTA: dns; mx.outside.test",
		"",
		`Final-Recipient: rfc822; ${recipient}`,
		"Action: failed",
		"Status: 5.1.1",
		"",
		"--report",
		"Content-Type: text/rfc822-headers",
		"",
		`From: ${SUPPORT_ADDRESS}`,
		`To: ${recipient}`,
		`Message-ID: <${originalId}>`,
		"",
		"--report--",
		"",
	].join("\r\n");
}

test("a bounced address is marked in the composer, asked about once, refused by the server and removable in Settings", async ({
	page,
}) => {
	const api = await apiContext(STORAGE_STATE);
	try {
		await setSendingSettings(api, { previewEnabled: false, undoSeconds: 0 });
		const mailboxId = await supportMailboxId(api);
		const token = uniqueToken("gone");
		const gone = `${token}@outside.test`;

		const originalId = await sendTo(api, mailboxId, gone, `First ${token}`);
		const subject = `Undelivered Mail Returned to Sender ${token}`;
		await deliverInbound(
			api,
			{ from: "mailer-daemon@outside.test", to: SUPPORT_ADDRESS, subject },
			bounceReport(subject, gone, originalId),
		);
		await expect.poll(async () => (await listed(api)).find((entry) => entry.address === gone)?.reason).toBe("bounce");

		// The server refuses a send that does not confirm the address, and sends one that does.
		const refused = await api.post("/api/send", {
			data: { from: SUPPORT_ADDRESS, to: gone, subject: `Refused ${token}`, text: "Hi", mailboxId },
		});
		expect(refused.status()).toBe(409);
		expect(await refused.json()).toMatchObject({ code: "SUPPRESSED_RECIPIENT", addresses: [gone] });
		await json(
			await api.post("/api/send", {
				data: {
					from: SUPPORT_ADDRESS,
					to: gone,
					subject: `Confirmed ${token}`,
					text: "Hi",
					mailboxId,
					confirmedSuppressed: [gone],
				},
			}),
		);

		// The composer marks the chip, and Send asks once before sending again with the address confirmed.
		await page.goto("/inbox");
		await page.getByRole("button", { name: "Compose" }).click();
		const to = page.getByLabel("To", { exact: true });
		await to.fill(gone);
		await to.press("Enter");
		const chip = page.locator("[data-recipient-warning]").filter({ hasText: gone });
		await expect(chip).toBeVisible();
		await expect(chip).toContainText("Mail to this address bounced before");
		await page.getByLabel("Subject").fill(`Composer ${token}`);
		await page.getByRole("textbox", { name: "Message body" }).fill("Trying again");
		const answers: number[] = [];
		page.on("response", (response) => {
			if (response.url().endsWith("/api/send") && response.request().method() === "POST")
				answers.push(response.status());
		});
		await page.getByRole("button", { name: "Send", exact: true }).click();
		const question = page.getByRole("alertdialog", { name: "Send to an address that bounced?" });
		await expect(question).toContainText(gone);
		await question.getByRole("button", { name: "Send anyway" }).click();
		await expect(page.getByText("Message sent")).toBeVisible();
		expect(answers).toEqual([409, 200]);

		// Settings lists it and takes it off the list.
		await page.goto("/settings/bounced-addresses");
		const row = page.locator(`[data-bounced-address="${gone}"]`);
		await expect(row).toContainText("Bounced (5.1.1)");
		await row.getByRole("button", { name: "Remove" }).click();
		await page
			.getByRole("alertdialog", { name: `Remove ${gone}?` })
			.getByRole("button", { name: "Remove" })
			.click();
		await expect(row).toHaveCount(0);
		expect((await listed(api)).some((entry) => entry.address === gone)).toBe(false);
		await json(
			await api.post("/api/send", {
				data: { from: SUPPORT_ADDRESS, to: gone, subject: `After ${token}`, text: "Hi", mailboxId },
			}),
		);
	} finally {
		await api.dispose();
	}
});
