import { expect, test } from "@playwright/test";
import { DOMAIN, STORAGE_STATE } from "./support/constants";
import { apiContext, buildMime, deliverInbound, uniqueToken } from "./support/helpers";
import { turnScreenerOff } from "./support/screener";

// Plus-addressing (upstream Mailflare #416): mail to name+tag@ reaches name@'s mailbox, and the stored message says
// which address it was sent to even when its own To field does not.
test("mail to a tagged address reaches the mailbox, and the original records the tagged recipient", async () => {
	const admin = await apiContext(STORAGE_STATE);
	await turnScreenerOff(admin);
	const token = uniqueToken("plus");
	const tagged = `support+${token}@${DOMAIN}`;

	// A Bcc or a list: the envelope names the tagged address, the To field does not.
	const subject = `Tagged ${token}`;
	const mail = { from: `"Shop" <orders@shop.test>`, to: tagged, subject, text: "Your receipt." };
	const stored = await deliverInbound(admin, mail, buildMime({ ...mail, to: "list@shop.test" }));
	const { message } = (await (await admin.get(`/api/messages/${stored.id}`)).json()) as {
		message: { toAddr: string };
	};
	expect(message.toAddr).toBe("list@shop.test");

	const original = await (await admin.get(`/api/messages/${stored.id}/original`)).text();
	expect(original.startsWith(`Delivered-To: ${tagged}\r\n`)).toBe(true);
	expect(original).toContain("To: list@shop.test");

	// Plain mail to the mailbox is stored exactly as it came.
	const plainSubject = `Untagged ${token}`;
	const plain = await deliverInbound(admin, {
		from: `"Shop" <orders@shop.test>`,
		to: `support@${DOMAIN}`,
		subject: plainSubject,
		text: "No tag.",
	});
	const plainOriginal = await (await admin.get(`/api/messages/${plain.id}/original`)).text();
	expect(plainOriginal).not.toContain("Delivered-To:");
	expect(stored.mailboxId, "the tagged mail is in support@'s mailbox").toBe(plain.mailboxId);
	await admin.dispose();
});
