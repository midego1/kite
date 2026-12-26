import { expect, test } from "@playwright/test";
import { PNG } from "./support/attachment-storage";
import { STORAGE_STATE, SUPPORT_ADDRESS } from "./support/constants";
import { apiContext, deliverInbound, openMessage, uniqueToken } from "./support/helpers";
import { runPaletteCommand } from "./support/palette-commands";

// A picture in an incoming mail is either drawn or listed: a reference written percent-encoded (RFC 2392) is drawn,
// and an inline file the body does not show is listed with the message's files and printed with them.

const picture = (filename: string, contentId: string) => ({
	filename,
	contentType: "image/png",
	content: PNG,
	disposition: "inline" as const,
	contentId,
});

test("a percent-encoded reference draws the picture", async ({ page }) => {
	const api = await apiContext(STORAGE_STATE);
	const token = uniqueToken("cid");
	const subject = `Encoded picture ${token}`;
	await deliverInbound(api, {
		from: `"Picture Sender" <pictures@outside.test>`,
		to: SUPPORT_ADDRESS,
		subject,
		html: `<p>Our new logo:</p><img src="CID:logo%40${token}.test" alt="Logo">`,
		related: true,
		attachments: [picture("logo.png", `logo@${token}.test`)],
	});
	await api.dispose();

	await page.goto("/inbox");
	await openMessage(page, subject);
	const logo = page.frameLocator('iframe[title="Message body"]').getByRole("img", { name: "Logo" });
	await expect
		.poll(() => logo.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0))
		.toBe(true);
});

test("an inline file the body does not show is listed in the conversation and in print", async ({ page }) => {
	await page.addInitScript(() => {
		window.print = () => {};
	});
	const api = await apiContext(STORAGE_STATE);
	const token = uniqueToken("cid");
	const originalId = `<${token}@outside.test>`;
	await deliverInbound(api, {
		from: `"Plan Sender" <plans@outside.test>`,
		to: SUPPORT_ADDRESS,
		subject: `Floor plan ${token}`,
		messageId: originalId,
		html: `<p>The plan is attached.</p><img src="cid:logo@${token}.test" alt="Logo">`,
		related: true,
		attachments: [picture("logo.png", `logo@${token}.test`), picture("floor-plan.png", `plan@${token}.test`)],
	});
	await deliverInbound(api, {
		from: `"Plan Sender" <plans@outside.test>`,
		to: SUPPORT_ADDRESS,
		subject: `Re: Floor plan ${token}`,
		text: `Did it arrive? ${token}`,
		inReplyTo: originalId,
	});
	await api.dispose();

	await page.goto("/inbox");
	await openMessage(page, `Re: Floor plan ${token}`);
	const earlier = page.getByRole("region", { name: "Earlier messages in this conversation" });
	await earlier.getByRole("button", { name: /Plan Sender/ }).click();
	await expect(earlier.locator("[data-attachment-chip]")).toHaveText(/floor-plan\.png/);

	await runPaletteCommand(page, "Print conversation");
	const printed = page.frameLocator("#kite-print-frame").locator(".print-attachments");
	await expect(printed).toContainText("floor-plan.png");
	await expect(printed).not.toContainText("logo.png");
});
