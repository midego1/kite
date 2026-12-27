import assert from "node:assert/strict";
import test from "node:test";
import { jmapContext } from "./support/jmap-database.mjs";
import { bundleModules } from "./support/modules-bundle.mjs";

/** What the files of a draft are in the mail that goes out. */
// The rules on their own, with a source map: they are in the coverage gate.
const { settleInlineFiles, withLinkedPictures, withoutRemovedPictures } = await bundleModules(
	"kite-inline-picture-rules-",
	[["settleInlineFiles, withLinkedPictures, withoutRemovedPictures", "src/lib/email/inline-picture-utils.ts"]],
);
const { buildMimeMessage, prepareCloudflareAttachments } = await bundleModules(
	"kite-inline-picture-send-",
	[
		["buildMimeMessage", "src/lib/email/mime-build-utils.ts"],
		["prepareCloudflareAttachments", "src/lib/email/cloud-attachment-utils.ts"],
	],
	// A wide slice of the app: its gated utility files are covered by their own tests.
	{ sourcemap: false },
);

const file = (filename, contentId, disposition = "inline", size = 4) => ({
	filename,
	type: "image/png",
	content: new ArrayBuffer(size),
	contentId,
	disposition,
});

test("a file the text shows goes inline with its Content-ID, every other one as an attachment", () => {
	const files = [
		file("plan.png", "<plan@x>", "attachment"),
		file("twin.png", "plan@x"),
		file("logo.png", "logo@x"),
		file("upload.png", undefined, "attachment"),
	];
	settleInlineFiles(files, '<p>Plan</p><img src="cid:plan%40x">');

	assert.deepEqual(
		files.map(({ disposition, contentId }) => [disposition, contentId]),
		[
			["inline", "plan@x"],
			["attachment", null],
			["attachment", null],
			["attachment", null],
		],
	);
});

test("a removed file takes only the pictures it alone answered", () => {
	const html = '<img src="cid:plan@x"><img src="cid:logo@x"><img src="cid:orphan@gone">';

	assert.equal(
		withoutRemovedPictures(html, { contentId: "<plan@x>" }, [{ contentId: "logo@x" }]),
		'<img src="cid:logo@x"><img src="cid:orphan@gone">',
	);
	// A second file with the same Content-ID still answers, and a file without one had no picture.
	assert.equal(withoutRemovedPictures(html, { contentId: "plan@x" }, [{ contentId: "plan@x" }]), html);
	assert.equal(withoutRemovedPictures(html, { contentId: null }, []), html);
});

test("a picture no file answers is not sent, and nothing else of the HTML changes", () => {
	// Fresh each time: settling marks the files.
	const files = () => [file("plan.png", "<plan@x>"), file("notes.pdf", "notes@x")];
	const kept = '<p>Plan</p><img src="cid:plan%40x"><img src="https://example.org/a.png"><img alt="none">';
	// A forwarded mail that quoted a picture without its part, and a file removed while the send was on its way.
	const html = `${kept}<IMG alt="a > b" SRC = 'cid:orphan&#64;gone'><a href="cid:gone@x">x</a><img src="cid:logo@x" />`;

	assert.equal(settleInlineFiles(files(), html), `${kept}<a href="cid:gone@x">x</a>`);
	// A file that is there answers, whatever its type; without any file, nothing does.
	assert.equal(settleInlineFiles(files(), '<img src="cid:notes@x">'), '<img src="cid:notes@x">');
	assert.equal(settleInlineFiles([], '<p>a</p><img src="cid:orphan@gone" alt="orphan">'), "<p>a</p>");
	assert.equal(settleInlineFiles(files(), undefined), undefined);
});

test("the built message relates the shown picture to the HTML and attaches the rest", () => {
	const attachments = [file("plan.png", "plan@x"), file("logo.png", "logo@x")];
	const html = '<p>Plan</p><img src="cid:plan@x">';
	settleInlineFiles(attachments, html);
	const { raw } = buildMimeMessage({
		from: "a@example.com",
		to: ["b@example.org"],
		subject: "Plan",
		html,
		attachments,
	});
	const message = new TextDecoder().decode(raw);

	const [beforeRelated] = message.split("multipart/related");
	assert.match(beforeRelated, /multipart\/mixed/);
	assert.equal(message.match(/^Content-ID: .*$/gm)?.join(), "Content-ID: <plan@x>");
	assert.match(message, /Content-Disposition: inline; filename="plan.png"/);
	assert.match(message, /Content-Disposition: attachment; filename="logo.png"/);
});

test("a picture that becomes a link is shown from it, and only the image address changes", () => {
	const html = `<a href="cid:big@x">see</a><img alt="a > b" SRC = 'cid:big&#64;x' width="10"><img src="cid:small@x">`;

	assert.equal(
		withLinkedPictures(html, new Map([["big@x", "https://kite.test/f/1?a=1&b=2"]])),
		`<a href="cid:big@x">see</a><img alt="a > b" SRC="https://kite.test/f/1?a=1&amp;b=2" width="10"><img src="cid:small@x">`,
	);
});

test("Cloudflare sends a picture too large for the mail as a link, and keeps the saved copy by Content-ID", async (t) => {
	const { database, ctx } = await jmapContext(t);
	database.db.exec(`
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, created_at)
			VALUES ('message-1', 'owner', 'mbx-000', 'outbound', 'owner@example.com', 'b@example.org', 'queued', 1);
		INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, disposition, content_id, created_at)
			VALUES ('big', 'message-1', 'big.png', 'image/png', 4000000, 'attachments/message-1/big', 'inline', 'big@x', 1);
	`);
	const large = { ...file("big.png", "big@x", "inline", 4_000_000), storageId: "big" };
	const prepared = await prepareCloudflareAttachments(
		{ ...ctx.env, APP_URL: "https://kite.test" },
		[large, file("small.png", "small@x")],
		{ subject: "Plan", html: '<img src="cid:big@x"><img src="cid:small@x">', headers: {} },
	);

	assert.deepEqual(
		prepared.attachments.map(({ filename }) => filename),
		["small.png"],
	);
	assert.match(prepared.sentHtml, /^<img src="https:\/\/kite\.test\/[^"]+"><img src="cid:small@x">/);
	assert.match(prepared.html, /^<img src="cid:big@x"><img src="cid:small@x">/);
	assert.match(prepared.html, /Download file/);
	assert.match(prepared.sentHtml, /Download file/);

	// The link is written once for every place the picture is used, and all of those count towards the limit.
	await assert.rejects(
		prepareCloudflareAttachments({ ...ctx.env, APP_URL: "https://kite.test" }, [large], {
			subject: "Plan",
			html: '<img src="cid:big@x">'.repeat(100_000),
			headers: {},
		}),
		/even with download links/,
	);
});

test("a reference means one file: the Content-ID as written before its decoded reading", () => {
	const files = [file("literal.png", "plan%40x"), file("decoded.png", "plan@x")];
	const html = '<img src="cid:plan%40x">';
	settleInlineFiles(files, html);

	assert.deepEqual(
		files.map(({ disposition }) => disposition),
		["inline", "attachment"],
	);
	// The one that travels keeps the address, though the other reading has a link.
	const links = new Map([
		["plan%40x", null],
		["plan@x", "https://kite.test/a"],
	]);
	assert.equal(withLinkedPictures(html, links), html);
});
