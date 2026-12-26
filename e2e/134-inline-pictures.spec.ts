import { crc32, deflateSync } from "node:zlib";
import { expect, test, type Page } from "@playwright/test";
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

/** A one-colour PNG of the given size. */
function png(width: number, height: number): Buffer {
	const chunk = (type: string, data: Buffer) => {
		const body = Buffer.concat([Buffer.from(type), data]);
		const out = Buffer.alloc(body.length + 8);
		out.writeUInt32BE(data.length, 0);
		body.copy(out, 4);
		out.writeUInt32BE(crc32(body), body.length + 4);
		return out;
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, 2], 8);
	const rows = Buffer.alloc((1 + width * 3) * height);
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(rows)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

const READER = 'iframe[title="Message body"]';

const size = (page: Page, frame: string, name: string) =>
	page
		.frameLocator(frame)
		.getByRole("img", { name, exact: true })
		.evaluate((image: HTMLImageElement) => `${image.offsetWidth}x${image.offsetHeight}`);

test("a squeezed picture in a table gets its size back, and the others stay as they are", async ({ page }) => {
	await page.addInitScript(() => {
		window.print = () => {};
	});
	const api = await apiContext(STORAGE_STATE);
	const token = uniqueToken("cid");
	const subject = `Signature logo ${token}`;
	const logo = `cid:logo@${token}.test`;
	const wide = `cid:wide@${token}.test`;
	const columns = ["One", "Two", "Three"]
		.map((name) => `<td><img src="${logo}" width="200" height="100" alt="${name}"></td>`)
		.join("");
	await deliverInbound(api, {
		from: `"Noor de Wit" <noor@outside.test>`,
		to: SUPPORT_ADDRESS,
		subject,
		html:
			// Signatures as mail programs write them.
			`<table width="100%"><tr><td width="120"><img src="${logo}" width="120" height="60" alt="Sized">` +
			`</td><td width="100%">Noor de Wit</td></tr></table>` +
			`<table width="100%"><tr><td><img src="${logo}" alt="Unsized"></td><td width="100%">Noor de Wit</td></tr></table>` +
			// Pictures the sender sized with a box, which must stay that size.
			`<table><tr><td width="200"><img src="${wide}" style="max-width:100%;height:auto" alt="In a cell"></td></tr></table>` +
			`<table><tr><td><a href="https://outside.test/" style="display:block;width:32px;height:32px;overflow:hidden">` +
			`<img src="${wide}" alt="Avatar"></a></td><td>Noor</td></tr></table>` +
			// A newsletter's three columns, which must still fit a phone.
			`<table width="600"><tr>${columns}</tr></table>`,
		related: true,
		attachments: [
			// Sent without a type of its own, as some programs send every signature picture.
			{
				...picture("image001.png", `logo@${token}.test`),
				content: png(120, 60),
				contentType: "application/octet-stream",
			},
			{ ...picture("image002.png", `wide@${token}.test`), content: png(800, 400) },
		],
	});
	await api.dispose();

	const sideways = () =>
		page
			.frameLocator(READER)
			.locator("html")
			.evaluate((root) => root.scrollWidth - root.clientWidth);

	await page.goto("/inbox");
	await openMessage(page, subject);
	await expect.poll(() => size(page, READER, "Sized")).toBe("120x60");
	await expect.poll(() => size(page, READER, "Unsized")).toBe("120x60");
	expect(await size(page, READER, "In a cell")).toBe("200x100");
	expect(await size(page, READER, "Avatar")).toBe("32x16");

	await page.setViewportSize({ width: 390, height: 844 });
	await expect.poll(() => size(page, READER, "Sized")).toBe("120x60");
	await expect.poll(sideways).toBe(0);
	expect(await size(page, READER, "In a cell")).toBe("200x100");
	for (const name of ["One", "Two", "Three"]) {
		const width = Number((await size(page, READER, name)).split("x")[0]);
		expect(width, name).toBeGreaterThan(60);
		expect(width, name).toBeLessThan(200);
	}

	await runPaletteCommand(page, "Print");
	await expect.poll(() => size(page, "#kite-print-frame", "Sized")).toBe("120x60");
	expect(await size(page, "#kite-print-frame", "In a cell")).toBe("200x100");
	await expect(page.frameLocator("#kite-print-frame").locator(".print-attachments")).toHaveCount(0);
});

test("a slow remote picture does not leave the logo beside it squeezed", async ({ page }) => {
	const api = await apiContext(STORAGE_STATE);
	const token = uniqueToken("cid");
	const subject = `Slow banner ${token}`;
	await deliverInbound(api, {
		from: `"Noor de Wit" <noor@outside.test>`,
		to: SUPPORT_ADDRESS,
		subject,
		html:
			`<table width="100%"><tr><td><img src="cid:logo@${token}.test" width="120" height="60" alt="Logo">` +
			`</td><td width="100%">Noor de Wit</td></tr></table><img src="https://images.e2e.test/banner.png" alt="Banner">`,
		related: true,
		attachments: [{ ...picture("logo.png", `logo@${token}.test`), content: png(120, 60) }],
	});
	await api.dispose();

	const banner = png(300, 50);
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	let asked = false;
	await page.route("**/api/remote-images?**", async (route) => {
		asked = true;
		await held;
		await route.fulfill({ status: 200, contentType: "image/png", body: banner });
	});

	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));

	await page.goto("/inbox");
	await openMessage(page, subject);
	await expect.poll(() => size(page, READER, "Logo")).toBe("120x60");
	await page.getByRole("button", { name: "Show images" }).click();
	await expect.poll(() => asked).toBe(true);
	// The new document is still loading, and the logo in it already has its size.
	await expect.poll(() => size(page, READER, "Logo")).toBe("120x60");
	const state = () =>
		page
			.frameLocator(READER)
			.locator("html")
			.evaluate((root) => root.ownerDocument.readyState);
	expect(await state()).not.toBe("complete");
	release();
	await expect.poll(state).toBe("complete");
	expect(errors).toEqual([]);
});

test("where holding a squeezed picture would harm the mail, the mail is drawn without it", async ({ page }) => {
	await page.addInitScript(() => {
		window.print = () => {};
	});
	await page.setViewportSize({ width: 1440, height: 900 });
	const api = await apiContext(STORAGE_STATE);
	const token = uniqueToken("cid");
	const subject = `Wide banner ${token}`;
	const image = (name: string, alt: string, width: number, height: number) =>
		`<img src="cid:${name}@${token}.test" width="${width}" height="${height}" alt="${alt}">`;
	// Each banner is squeezed, and holding it at its width would take the logo away in the first table and shrink the
	// photo in the second.
	await deliverInbound(api, {
		from: `"Noor de Wit" <noor@outside.test>`,
		to: SUPPORT_ADDRESS,
		subject,
		html:
			`<table width="600"><tr><td>${image("banner", "First banner", 600, 120)}</td><td width="100%"></td></tr>` +
			`<tr><td>Tel</td><td>${image("logo", "Logo", 120, 60)}</td></tr></table>` +
			`<table width="100%"><tr><td>${image("banner", "Second banner", 600, 120)}</td><td></td></tr>` +
			`<tr><td>Tel</td><td width="100%">${image("photo", "Photo", 300, 150)}</td></tr></table>`,
		related: true,
		attachments: [
			{ ...picture("banner.png", `banner@${token}.test`), content: png(600, 120) },
			{ ...picture("logo.png", `logo@${token}.test`), content: png(120, 60) },
			{ ...picture("photo.png", `photo@${token}.test`), content: png(300, 150) },
		],
	});
	await api.dispose();

	const sideways = () =>
		page
			.frameLocator(READER)
			.locator("html")
			.evaluate((root) => root.scrollWidth - root.clientWidth);
	const loaded = () =>
		page
			.frameLocator(READER)
			.locator("html")
			.evaluate((root) => root.ownerDocument.readyState);
	const unheld = () =>
		page
			.frameLocator(READER)
			.locator("img")
			.evaluateAll((images: HTMLImageElement[]) => images.every((picture) => !picture.style.minWidth));
	const asDrawn = async (frame: string) => {
		await expect.poll(() => size(page, frame, "Logo")).toBe("120x60");
		expect(await size(page, frame, "Photo")).toBe("300x150");
	};

	await page.goto("/inbox");
	await openMessage(page, subject);
	await expect.poll(loaded).toBe("complete");
	await asDrawn(READER);
	await expect.poll(sideways).toBe(0);
	expect(await unheld()).toBe(true);

	await page.setViewportSize({ width: 390, height: 844 });
	await asDrawn(READER);
	await expect.poll(sideways).toBe(0);
	expect(await unheld()).toBe(true);

	await runPaletteCommand(page, "Print");
	await asDrawn("#kite-print-frame");
});
