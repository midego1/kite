import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { bundleModules } from "./support/modules-bundle.mjs";

/**
 * A picture in a mail is either drawn or listed. Real MIME goes through `parseRawMime`, then through what Print shows
 * (the reader's sanitizer and the same matching and list rules).
 */
const { parseRawMime, toPrintMessage, createEmailHtmlSanitizer, createInlineFiles } = await bundleModules(
	"kite-reader-inline-files-",
	[
		["parseRawMime", "src/lib/email/parse.ts"],
		["toPrintMessage", "src/components/messages/print/print-document-utils.ts"],
		["createEmailHtmlSanitizer", "src/app/(dashboard)/inbox/[messageId]/email-html-sanitizer-utils.ts"],
		["createInlineFiles", "src/components/messages/inline-files-utils.ts"],
	],
	// A wide slice of the app: its gated utility files are covered by their own tests.
	{ sourcemap: false },
);

const { window } = new JSDOM("<!doctype html><body></body>", { url: "https://kite.example/inbox" });
const sanitize = createEmailHtmlSanitizer(window);

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function part({ name, type = "image/png", contentId, disposition = "inline" }) {
	return [
		`Content-Type: ${type}; name="${name}"`,
		`Content-Disposition: ${disposition}; filename="${name}"`,
		...(contentId === undefined ? [] : [`Content-ID: <${contentId}>`]),
		"Content-Transfer-Encoding: base64",
		"",
		PNG,
	].join("\r\n");
}

/** The message as Kite stores it, then as it prints it: which files the body draws and which are listed. */
async function print(html, files, { text = "Hello", attachmentIds, drawsImages } = {}) {
	const body = html === null ? ["Content-Type: text/plain", "", text] : ["Content-Type: text/html", "", html];
	const raw = [
		"From: sender@outside.test",
		"To: reader@kite.test",
		"Subject: Pictures",
		"MIME-Version: 1.0",
		'Content-Type: multipart/related; boundary="b"',
		"",
		"--b",
		body.join("\r\n"),
		...files.flatMap((file) => ["--b", part(file)]),
		"--b--",
		"",
	].join("\r\n");
	const parsed = await parseRawMime(new TextEncoder().encode(raw).buffer);
	const attachments = parsed.attachments.map((attachment, index) => ({
		id: attachmentIds?.[index] ?? `att-${index + 1}`,
		filename: attachment.filename,
		type: attachment.type,
		size: files[index].size ?? 68,
		disposition: attachment.disposition,
		contentId: attachment.contentId,
	}));
	const message = toPrintMessage(
		{
			id: "m1",
			subject: "Pictures",
			fromAddr: "sender@outside.test",
			toAddr: "reader@kite.test",
			createdAt: "2026-01-01T00:00:00.000Z",
			textBody: parsed.text,
			htmlBody: parsed.html,
			attachments,
			blockRemoteImages: true,
		},
		{ sanitize, formatDate: (value) => value, drawsImages },
	);
	const document = new window.DOMParser().parseFromString(message.html ?? "", "text/html");
	return {
		html: message.html,
		/** The ids of the attachments each drawn picture loads, in order; any other source as written. */
		drawn: [...document.querySelectorAll("img")].map((image) => {
			const source = image.getAttribute("src");
			return /^\/api\/messages\/m1\/attachments\/([^/?]+)\?preview=1$/.exec(source)?.[1] ?? source;
		}),
		listed: message.attachments.map((attachment) => attachment.filename),
	};
}

const logo = { name: "logo.png", contentId: "logo@kite" };

test("a reference is drawn however the sender wrote it, and its file is not listed", async () => {
	for (const [name, html, contentId] of [
		["as written", '<img src="cid:logo@kite">', "logo@kite"],
		["percent-encoded (RFC 2392)", '<img src="cid:logo%40kite">', "logo@kite"],
		["the scheme in capitals", '<img src="CID:logo@kite">', "logo@kite"],
		["an entity in the reference", '<img src="cid:logo&#64;kite">', "logo@kite"],
		["an entity in the scheme", '<img src="c&#105;d:logo@kite">', "logo@kite"],
		["spaces around", '<img src=" cid:logo@kite ">', "logo@kite"],
		["a space in the id", '<img src="cid:my logo@kite">', "my logo@kite"],
		["a percent sign in the id", '<img src="cid:100%logo@kite">', "100%logo@kite"],
		["an id that looks percent-encoded", '<img src="cid:a%40b">', "a%40b"],
		["an ampersand in the id", '<img src="cid:a&amp;b@kite">', "a&b@kite"],
	]) {
		const result = await print(html, [{ name: "logo.png", contentId }]);
		assert.deepEqual(result.drawn, ["att-1"], name);
		assert.deepEqual(result.listed, [], name);
	}
});

test("a Content-ID is matched whole, never as the start of a longer one", async () => {
	const files = [
		{ name: "one.png", contentId: "1" },
		{ name: "twelve.png", contentId: "12" },
	];
	const result = await print('<img src="cid:12">', files);
	assert.deepEqual(result.drawn, ["att-2"]);
	assert.deepEqual(result.listed, ["one.png"]);
	// A reference to a file the message does not have draws nothing instead of a piece of another one.
	const missing = await print('<img src="cid:123">', files);
	assert.deepEqual(missing.drawn, []);
	assert.deepEqual(missing.listed, ["one.png", "twelve.png"]);
});

test("the id as written wins over its decoded form", async () => {
	const files = [
		{ name: "decoded.png", contentId: "a@b" },
		{ name: "written.png", contentId: "a%40b" },
	];
	const result = await print('<img src="cid:a%40b">', files);
	assert.deepEqual(result.drawn, ["att-2"]);
	assert.deepEqual(result.listed, ["decoded.png"]);
});

test("an inline file the body does not draw is listed", async () => {
	const unused = { name: "scan.png", contentId: "scan@kite" };
	for (const [name, html, files] of [
		["nothing refers to it", '<p>Hello</p><img src="cid:logo@kite">', [logo, unused]],
		["it has no Content-ID", '<img src="cid:logo@kite">', [logo, { name: "scan.png" }]],
		[
			"only text names it",
			'<img src="cid:logo@kite"><p>cid:scan@kite</p><!-- <img src="cid:scan@kite"> -->',
			[logo, unused],
		],
		[
			"only a background names it",
			'<img src="cid:logo@kite"><table background="cid:scan@kite"></table>',
			[logo, unused],
		],
		[
			"only a style names it",
			'<img src="cid:logo@kite"><div style="background:url(cid:scan@kite)">x</div>',
			[logo, unused],
		],
		[
			"its picture is hidden",
			'<img src="cid:logo@kite"><img src="cid:scan@kite" style="display:none">',
			[logo, unused],
		],
		[
			"it is in a hidden block",
			'<img src="cid:logo@kite"><div style="display: none"><p><img src="cid:scan@kite"></p></div>',
			[logo, unused],
		],
		[
			"its picture has no size",
			'<img src="cid:logo@kite"><img src="cid:scan@kite" width="0" height="0">',
			[logo, unused],
		],
		["its element is dropped", '<img src="cid:logo@kite"><svg><image href="cid:scan@kite"/></svg>', [logo, unused]],
	]) {
		assert.deepEqual((await print(html, files)).listed, ["scan.png"], name);
	}
});

test("a picture the body shows once counts, also next to a hidden copy of it", async () => {
	const result = await print('<img src="cid:logo@kite" style="display:none"><img src="cid:logo@kite">', [logo]);
	assert.deepEqual(result.listed, []);
});

test("a file a picture cannot show is listed even when one points at it", async () => {
	for (const file of [
		{ name: "report.pdf", type: "application/pdf", contentId: "logo@kite" },
		{ name: "photo.tiff", type: "image/tiff", contentId: "logo@kite" },
		// A program with an image type: the download route refuses to serve it inline.
		{ name: "setup.exe", type: "image/png", contentId: "logo@kite" },
	]) {
		assert.deepEqual((await print('<img src="cid:logo@kite">', [file])).listed, [file.name], file.name);
	}
});

// Mail that came in has no `cid:` links left (intake strips them); HTML stored without that pass still can.
test("a link to a file opens it and does not count as showing it", () => {
	const inlineFiles = createInlineFiles("m1", [
		{ id: "att-1", contentId: "<logo@kite>", type: "image/png", filename: "logo.png", size: 68 },
	]);
	const html = sanitize('<a href="CID:logo%40kite">the scan</a>', { inlineFiles });
	assert.match(html, /href="\/api\/messages\/m1\/attachments\/att-1\?preview=1"/);
	assert.deepEqual([...inlineFiles.shown], []);
});

test("a mail shown as plain text lists every inline file", async () => {
	const result = await print(null, [logo, { name: "scan.png" }], { text: "See cid:logo@kite" });
	assert.equal(result.html, null);
	assert.deepEqual(result.listed, ["logo.png", "scan.png"]);
});

test("files sent as attachments stay listed, also when the body draws them", async () => {
	const result = await print('<img src="cid:logo@kite">', [{ ...logo, disposition: "attachment" }]);
	assert.deepEqual(result.drawn, ["att-1"]);
	assert.deepEqual(result.listed, ["logo.png"]);
});

test("a crafted Content-ID or reference puts nothing of the sender's into the address", async () => {
	for (const contentId of ['"><script>alert(1)</script>', "__proto__", "constructor", "x?download=1", "../../x"]) {
		const reference = contentId.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
		const result = await print(`<img src="cid:${reference}">`, [{ name: "a.png", contentId }]);
		assert.doesNotMatch(result.html ?? "", /script|alert|download=1|\.\./, contentId);
		for (const source of result.drawn) assert.equal(source, "att-1", contentId);
	}
	// A name that is a property of every object names no file.
	const inherited = await print('<img src="cid:constructor"><img src="cid:__proto__">', [logo]);
	assert.deepEqual(inherited.drawn, []);
});

test("large hostile bodies are resolved in one pass", async () => {
	const files = Array.from({ length: 200 }, (_, index) => ({ name: `f${index}.png`, contentId: `${index}` }));
	const started = performance.now();
	for (const html of [
		`<img src="cid:${"%4".repeat(200_000)}">`,
		`<img src="cid:${"%40".repeat(150_000)}${" ".repeat(150_000)}x">`,
		'<img src="cid:7">'.repeat(3_000),
		`${"<div>".repeat(400)}${'<img src="cid:7">'.repeat(3_000)}`,
	]) {
		await print(html, files);
	}
	// Each of these takes minutes when the work grows with the square of the size.
	assert.ok(performance.now() - started < 30_000);
});

test("a picture with no size or no opacity is listed, and the style wins over the size attribute", async () => {
	for (const attributes of [
		'style="width:0"',
		'style="max-width:0px"',
		'style="opacity:0"',
		'width="0"',
		'style="display:contents"',
	]) {
		const { listed } = await print(`<img src="cid:logo@kite" ${attributes}>`, [logo]);
		assert.deepEqual(listed, ["logo.png"], attributes);
	}
	const around = await print('<div style="opacity:0"><img src="cid:logo@kite"></div>', [logo]);
	assert.deepEqual(around.listed, ["logo.png"]);
	const unwrapped = await print('<div style="display:contents"><img src="cid:logo@kite"></div>', [logo]);
	assert.deepEqual(unwrapped.listed, []);
	const wide = await print('<img src="cid:logo@kite" width="0" style="width:160px">', [logo]);
	assert.deepEqual(wide.drawn, ["att-1"]);
	assert.deepEqual(wide.listed, []);
});

test("the text PDF draws no picture, so it names every file", async () => {
	const { listed } = await print('<p>Logo:</p><img src="cid:logo@kite">', [logo], { drawsImages: false });
	assert.deepEqual(listed, ["logo.png"]);
});

test("a picture sent without a type of its own is drawn by its name, and then not listed", async () => {
	for (const extension of ["png", "jpg", "JPEG", "gif", "webp"]) {
		const file = { name: `image001.${extension}`, type: "application/octet-stream", contentId: "logo@kite" };
		const result = await print('<img src="cid:logo@kite">', [file]);
		assert.deepEqual(result.drawn, ["att-1"], extension);
		assert.deepEqual(result.listed, [], extension);
	}
	const bare = createInlineFiles("m1", [
		{ id: "att-1", contentId: "logo@kite", type: "", filename: "image001.png", size: 68 },
	]);
	assert.equal(bare.find("cid:logo@kite").drawable, true);
	for (const file of [
		{ name: "data.bin", type: "application/octet-stream" },
		{ name: "page.png.html", type: "application/octet-stream" },
		// A type that does say something is believed over the name.
		{ name: "notes.png", type: "application/pdf" },
	]) {
		const { listed } = await print('<img src="cid:logo@kite">', [{ ...file, contentId: "logo@kite" }]);
		assert.deepEqual(listed, [file.name], file.name);
	}
});

test("an empty picture is listed: there is nothing to draw", async () => {
	const { listed } = await print('<img src="cid:logo@kite">', [{ ...logo, size: 0 }]);
	assert.deepEqual(listed, ["logo.png"]);
});

test("a height attribute of nothing does not hide a picture, which is drawn at its own height", async () => {
	for (const attributes of ['height="0"', 'width="120" height="0"']) {
		const { listed } = await print(`<img src="cid:logo@kite" ${attributes}>`, [logo]);
		assert.deepEqual(listed, [], attributes);
	}
	const styled = await print('<img src="cid:logo@kite" style="height:0">', [logo]);
	assert.deepEqual(styled.listed, ["logo.png"]);
});
