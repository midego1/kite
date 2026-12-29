import assert from "node:assert/strict";
import test from "node:test";
import { jmapContext } from "./support/jmap-database.mjs";
import { bundleModules } from "./support/modules-bundle.mjs";

/** The pictures in the text of a message being written, and what goes out of them. */
// The rules on their own, with a source map: they are in the coverage gate.
const { hasUnnamedFile, withLinkedPictures, withoutNewUnansweredPictures, withoutRemovedPictures } =
	await bundleModules("kite-inline-picture-rules-", [
		[
			"hasUnnamedFile, withLinkedPictures, withoutNewUnansweredPictures, withoutRemovedPictures",
			"src/lib/email/inline-picture-utils.ts",
		],
	]);
const { prepareCloudflareAttachments } = await bundleModules(
	"kite-inline-picture-send-",
	[["prepareCloudflareAttachments", "src/lib/email/cloud-attachment-utils.ts"]],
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

test("a new picture no file answers is left out, and nothing else of the HTML changes", () => {
	const files = [file("plan.png", "<plan@x>"), file("notes.pdf", "notes@x")];
	const without = (html, stored = null) => withoutNewUnansweredPictures(html, stored, files);
	const kept = '<p>Plan</p><img src="cid:plan%40x"><img src="https://example.org/a.png"><img alt="none">';
	const html = `${kept}<IMG alt="a > b" SRC = 'cid:orphan&#64;gone'><a href="cid:gone@x">x</a><img src="cid:logo@x" />`;

	assert.equal(without(html), `${kept}<a href="cid:gone@x">x</a>`);
	// A file that is there answers, whatever its type.
	assert.equal(without('<img src="cid:notes@x">'), '<img src="cid:notes@x">');
	assert.equal(withoutNewUnansweredPictures('<p>a</p><img src="cid:orphan@gone" alt="orphan">', null, []), "<p>a</p>");
});

test("a reference the stored draft already holds stays, however it is written now", () => {
	const stored = '<p>Old</p><img src="cid:<logo@x>"><img src="CID:Other@x">';
	const html = '<img src="cid:%3Clogo@x%3E"><img src="cid:Other@x"><img src="cid:other@x">';

	assert.equal(withoutNewUnansweredPictures(html, stored, []), '<img src="cid:%3Clogo@x%3E"><img src="cid:Other@x">');
});

test("what the stored draft holds is read as a browser reads it", () => {
	for (const [stored, written] of [
		['<image src="cid:a@x">', '<img src="cid:a@x">'],
		['<![CDATA[><img src="cid:a@x">]]>', '<img src="cid:a@x">'],
		['<img src="cid:a\u0000@x">', '<img src="cid:a\ufffd@x">'],
	])
		assert.equal(withoutNewUnansweredPictures(written, stored, []), written, stored);
});

test("a file is unnamed until a picture means it, by the lookup and not by how it is spelled", () => {
	const files = [file("plan.png", "<plan@x>"), file("logo.png", "logo@x")];
	const both = '<img src="cid:plan%40x"><img src="cid:logo@x"><img src="cid:PLAN@x">';

	assert.equal(hasUnnamedFile(both, files), false);
	assert.equal(hasUnnamedFile('<img src="cid:logo@x"><img src="cid:logo@x"><a href="cid:plan@x">x</a>', files), true);
	// A file without a Content-ID cannot be named; with no file there is none to mean.
	assert.equal(hasUnnamedFile(both, [...files, file("notes.txt", null)]), true);
	assert.equal(hasUnnamedFile(both, []), false);
});

test("a file answers a new picture by its Content-ID in another spelling or by its file name", () => {
	const files = [file("p.png", "<plan@x>")];
	for (const reference of ["cid:PLAN@x", "cid:%3Cplan@x%3E", "cid:p.png", "cid:P.PNG"]) {
		const html = `<p>Room</p><img src="${reference}">`;
		assert.equal(withoutNewUnansweredPictures(html, '<p>Room</p><img src="cid:plan@x">', files), html, reference);
	}
	assert.equal(
		withoutNewUnansweredPictures('<p>Room</p><img src="cid:plan@x"><img src="cid:orphan@gone">', null, files),
		'<p>Room</p><img src="cid:plan@x">',
	);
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

test("the link a picture is shown from is that of the file the composer showed, however it goes along", async (t) => {
	const { database, ctx } = await jmapContext(t);
	database.db.exec(`
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, created_at)
			VALUES ('message-1', 'owner', 'mbx-000', 'outbound', 'owner@example.com', 'b@example.org', 'queued', 1);
		INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, disposition, content_id, created_at)
			VALUES ('first', 'message-1', 'first.png', 'image/png', 4000000, 'attachments/message-1/first', 'attachment', 'same@x', 1);
	`);
	const env = { ...ctx.env, APP_URL: "https://kite.test" };
	// A mail app's attachment that its HTML shows, too large for the mail, and an inline file that shares its Content-ID.
	const first = { ...file("first.png", "<same@x>", "attachment", 4_000_000), storageId: "first" };
	const prepared = await prepareCloudflareAttachments(env, [first, file("second.png", "same@x")], {
		subject: "Plan",
		html: '<img src="cid:same@x">',
		headers: {},
	});

	assert.match(prepared.sentHtml, /^<img src="https:\/\/kite\.test\/[^"]+">/);
	assert.match(prepared.html, /^<img src="cid:same@x">/);
});

test("a reference means one file: the Content-ID as written before its decoded reading", () => {
	const html = '<img src="cid:plan%40x">';
	// The one that travels keeps the address, though the other reading has a link.
	const links = new Map([
		["plan%40x", null],
		["plan@x", "https://kite.test/a"],
	]);
	assert.equal(withLinkedPictures(html, links), html);
});
