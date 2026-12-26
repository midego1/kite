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

test("a picture in a table keeps its size beside a cell that takes all the room", async ({ page }) => {
	await page.addInitScript(() => {
		window.print = () => {};
	});
	const api = await apiContext(STORAGE_STATE);
	const token = uniqueToken("cid");
	const subject = `Signature logo ${token}`;
	// A signature as mail programs write it, and a newsletter's three columns that must still fit a phone.
	const columns = ["One", "Two", "Three"]
		.map((name) => `<td><img src="cid:logo@${token}.test" width="200" height="120" alt="${name}"></td>`)
		.join("");
	await deliverInbound(api, {
		from: `"Noor de Wit" <noor@outside.test>`,
		to: SUPPORT_ADDRESS,
		subject,
		html:
			`<table width="100%"><tr><td width="120"><img src="cid:logo@${token}.test" width="120" height="60" alt="Sized">` +
			`</td><td width="100%">Noor de Wit</td></tr></table>` +
			`<table width="100%"><tr><td><img src="cid:logo@${token}.test" alt="Unsized"></td>` +
			`<td width="100%">Noor de Wit</td></tr></table><table width="600"><tr>${columns}</tr></table>`,
		related: true,
		// Sent without a type of its own, as some programs send every signature picture.
		attachments: [{ ...picture("image001.png", `logo@${token}.test`), contentType: "application/octet-stream" }],
	});
	await api.dispose();

	const size = (frame: string, name: string) =>
		page
			.frameLocator(frame)
			.getByRole("img", { name, exact: true })
			.evaluate((image: HTMLImageElement) => `${image.offsetWidth}x${image.offsetHeight}`);
	const sideways = (frame: string) =>
		page
			.frameLocator(frame)
			.locator("html")
			.evaluate((root) => root.scrollWidth - root.clientWidth);
	const reader = 'iframe[title="Message body"]';

	await page.goto("/inbox");
	await openMessage(page, subject);
	// The test image is 2×2, so it is square at any width (mail is drawn with `height: auto`), and 2×2 without one.
	await expect.poll(() => size(reader, "Sized")).toBe("120x120");
	await expect.poll(() => size(reader, "Unsized")).toBe("2x2");

	await page.setViewportSize({ width: 390, height: 844 });
	await expect.poll(() => size(reader, "Sized")).toBe("120x120");
	await expect.poll(() => sideways(reader)).toBe(0);
	for (const name of ["One", "Two", "Three"]) {
		const width = Number((await size(reader, name)).split("x")[0]);
		expect(width, name).toBeGreaterThan(60);
		expect(width, name).toBeLessThan(200);
	}

	await runPaletteCommand(page, "Print");
	await expect.poll(() => size("#kite-print-frame", "Sized")).toBe("120x120");
	await expect(page.frameLocator("#kite-print-frame").locator(".print-attachments")).toHaveCount(0);
});
