import assert from "node:assert/strict";
import test from "node:test";
import { draftFixture as fixture } from "./support/jmap-draft.mjs";

/**
 * `Email/set` create through the real JMAP processor on a migrated SQLite database (issue #673): what a draft holds
 * after a create with `bodyStructure` or with `textBody`, `htmlBody` and `attachments`, what a refused create leaves
 * behind (nothing), and that the text reaches the sending provider through `EmailSubmission/set`.
 */

const MIB = 1024 * 1024;
const TEXT = "Hello in plain text";
const HTML = '<p>Hello in <b>HTML</b></p><img src="cid:logo@kite">';
const PLAIN_PART = { type: "text/plain", partId: "t" };
const HTML_PART = { type: "text/html", partId: "h" };
const bodyValues = { t: { value: TEXT }, h: { value: HTML } };
const multipart = (subtype, ...subParts) => ({ type: `multipart/${subtype}`, subParts });

async function files(upload) {
	const logo = await upload("png bytes", "image/png", "logo.png");
	const report = await upload("report bytes", "application/pdf", "report.pdf");
	return {
		logo: { type: "image/png", blobId: logo, cid: "logo@kite", disposition: "inline" },
		report: { type: "application/pdf", blobId: report, disposition: "attachment" },
	};
}

const LOGO_ROW = ["logo.png", "image/png", "inline", "logo@kite"];
const REPORT_ROW = ["report.pdf", "application/pdf", "attachment", null];

test("a draft created with bodyStructure keeps its text, HTML and files in every accepted layout", async (t) => {
	const { upload, create, stored, calls } = await fixture(t);
	const { logo, report } = await files(upload);
	const alternative = multipart("alternative", PLAIN_PART, HTML_PART);
	for (const [name, bodyStructure, expected] of [
		["plain alone", PLAIN_PART, { text: TEXT, html: null, files: [] }],
		["HTML alone", HTML_PART, { text: null, html: HTML, files: [] }],
		["alternative", alternative, { text: TEXT, html: HTML, files: [] }],
		["related", multipart("related", HTML_PART, logo), { text: null, html: HTML, files: [LOGO_ROW] }],
		["mixed", multipart("mixed", alternative, report), { text: TEXT, html: HTML, files: [REPORT_ROW] }],
		[
			"mixed, related, alternative",
			multipart("mixed", multipart("related", alternative, logo), report),
			{ text: TEXT, html: HTML, files: [LOGO_ROW, REPORT_ROW] },
		],
		[
			"alternative with a related HTML",
			multipart("alternative", PLAIN_PART, multipart("related", HTML_PART, logo)),
			{ text: TEXT, html: HTML, files: [LOGO_ROW] },
		],
		[
			"a cid in angle brackets, stored without them",
			multipart("related", HTML_PART, { ...logo, cid: "<logo@kite>" }),
			{ text: null, html: HTML, files: [LOGO_ROW] },
		],
		[
			"inline without a cid",
			multipart("mixed", PLAIN_PART, { ...report, disposition: "inline" }),
			{ text: TEXT, html: null, files: [REPORT_ROW] },
		],
		[
			"a file in mixed that has a cid and no disposition",
			multipart("mixed", PLAIN_PART, { type: "application/pdf", blobId: report.blobId, cid: "ref@kite" }),
			{ text: TEXT, html: null, files: [["report.pdf", "application/pdf", "attachment", "ref@kite"]] },
		],
	]) {
		const { id, ...draft } = stored(await create({ bodyStructure, bodyValues }));
		assert.deepEqual(draft, expected, name);
		// What the client reads back is what it sent.
		const [[, got]] = await calls([["Email/get", { accountId: "owner", ids: [id], fetchAllBodyValues: true }, "g"]]);
		const values = Object.values(got.list[0].bodyValues).map((body) => body.value);
		assert.deepEqual(values, [expected.text, expected.html].filter(Boolean), name);
		assert.equal(got.list[0].attachments.length, expected.files.length, name);
	}
});

test("a refused create leaves no draft and no stored object behind", async (t) => {
	const { env, upload, create, count, objectKeys } = await fixture(t);
	const { logo, report } = await files(upload);
	const theirs = await upload("theirs", "text/plain", "theirs.txt", "other");
	const before = { messages: count("messages"), files: count("message_attachments"), objects: await objectKeys() };
	const untouched = async (name) =>
		assert.deepEqual(
			{ messages: count("messages"), files: count("message_attachments"), objects: await objectKeys() },
			before,
			name,
		);

	const missing = ["up~upl_missing", theirs, "att~att_missing", "msg~msg_missing", "up~../owner", "nonsense"];
	const parts = [...missing, missing[0]].map((blobId) => ({ type: "text/plain", blobId }));
	for (const [name, body] of [
		["bodyStructure", { bodyStructure: multipart("mixed", PLAIN_PART, report, ...parts) }],
		["attachments", { textBody: [PLAIN_PART], attachments: [report, ...parts] }],
	]) {
		const notFound = await create({ ...body, bodyValues });
		assert.deepEqual(notFound.notCreated.d, { type: "blobNotFound", notFound: missing }, name);
		assert.deepEqual(notFound.created, {});
		await untouched(name);
	}

	for (const [name, body, properties] of [
		["two texts in a row", { bodyStructure: multipart("mixed", PLAIN_PART, HTML_PART) }, ["bodyStructure"]],
		["HTML before plain", { bodyStructure: multipart("alternative", HTML_PART, PLAIN_PART) }, ["bodyStructure"]],
		["an unknown multipart", { bodyStructure: multipart("signed", PLAIN_PART, logo) }, ["bodyStructure"]],
		["a partId with no value", { bodyStructure: { type: "text/plain", partId: "x" } }, ["bodyStructure"]],
		[
			"bodyStructure with textBody",
			{ bodyStructure: PLAIN_PART, textBody: [PLAIN_PART] },
			["bodyStructure", "textBody"],
		],
		[
			"bodyStructure with attachments",
			{ bodyStructure: PLAIN_PART, attachments: [report] },
			["bodyStructure", "attachments"],
		],
		["textBody with no value", { textBody: [{ type: "text/plain", partId: "x" }] }, ["textBody"]],
		["textBody by blobId", { textBody: [{ type: "text/plain", blobId: report.blobId }] }, ["textBody"]],
		["htmlBody with two parts", { htmlBody: [HTML_PART, HTML_PART] }, ["htmlBody"]],
	]) {
		const result = await create({ bodyValues, ...body });
		assert.equal(result.notCreated.d?.type, "invalidProperties", name);
		assert.deepEqual(result.notCreated.d.properties, properties, name);
		await untouched(name);
	}

	// Text that no body property names would be lost.
	for (const [name, body] of [
		["bodyValues alone", {}],
		["empty lists and null", { textBody: [], htmlBody: null, bodyStructure: null }],
		["files only", { attachments: [report] }],
	]) {
		const result = await create({ bodyValues, ...body });
		assert.equal(result.notCreated.d?.type, "invalidProperties", name);
		assert.deepEqual(result.notCreated.d.properties, ["bodyValues"], name);
		await untouched(name);
	}

	// Text beside named parts that are all empty would be lost too.
	for (const [name, body] of [
		["flat", { textBody: [PLAIN_PART], htmlBody: [HTML_PART] }],
		["bodyStructure", { bodyStructure: multipart("alternative", PLAIN_PART, HTML_PART) }],
	]) {
		const result = await create({ ...body, bodyValues: { t: { value: "" }, h: { value: "" }, x: { value: TEXT } } });
		assert.deepEqual(
			[result.notCreated.d?.type, result.notCreated.d?.properties],
			["invalidProperties", ["bodyValues"]],
		);
		await untouched(name);
	}

	// A line break or control character in a file's strings, and entries that are no blob, in both forms.
	for (const [name, file] of [
		["a line break in the type", { ...report, type: "application/pdf\r\nX-Injected: 1" }],
		["a line break in the cid", { ...report, cid: "a@kite>\nX-Injected: 1" }],
		["a line break in the name", { ...report, name: "a.pdf\r\nX-Injected: 1" }],
		["a DEL in the cid", { ...report, cid: "a\u007f" }],
		["a C1 control in the type", { ...report, type: "application/pdf\u0085" }],
		["a type that is no string", { ...report, type: { a: 1 } }],
		["no blobId", { type: "application/pdf" }],
		["text by partId", PLAIN_PART],
	]) {
		for (const [property, body] of [
			["attachments", { textBody: [PLAIN_PART], attachments: [file] }],
			["bodyStructure", { bodyStructure: multipart("mixed", PLAIN_PART, file) }],
		]) {
			const { d } = (await create({ ...body, bodyValues })).notCreated;
			assert.deepEqual([d?.type, d?.properties], ["invalidProperties", [property]], `${name}: ${property}`);
			await untouched(name);
		}
	}
	assert.deepEqual((await create({ attachments: "a" })).notCreated.d?.properties, ["attachments"]);

	// Too many files, or too much text, are refused before any upload is read.
	const reads = t.mock.method(env.BUCKET, "get");
	const eleven = Array.from({ length: 11 }, () => report);
	const long = (bytes) => `${"é".repeat(bytes / 2)}x`;
	for (const [name, body] of [
		["eleven files", { bodyStructure: multipart("mixed", PLAIN_PART, ...eleven) }],
		["eleven attachments", { textBody: [PLAIN_PART], attachments: eleven }],
		["text over 2 MiB", { textBody: [PLAIN_PART], bodyValues: { t: { value: long(2 * MIB) } } }],
		["HTML over 4 MiB", { htmlBody: [HTML_PART], bodyValues: { h: { value: long(4 * MIB) } } }],
		["text over 2 MiB in bodyStructure", { bodyStructure: PLAIN_PART, bodyValues: { t: { value: long(2 * MIB) } } }],
	]) {
		assert.equal((await create({ bodyValues, ...body })).notCreated.d?.type, "tooLarge", name);
		await untouched(name);
	}
	assert.equal(reads.mock.callCount(), 0);
	const most = "x".repeat(2 * MIB);
	const kept = await create({ textBody: [PLAIN_PART], bodyValues: { t: { value: most } } });
	assert.equal(kept.created.d?.size, 2 * MIB, "exactly the limit is kept");
});

test("the flat form keeps working: Kite's Mac app, an empty draft and empty values", async (t) => {
	const { upload, create, stored } = await fixture(t);
	const { logo, report } = await files(upload);
	// As apps/macos/crates/kite-core/src/compose/sync.rs writes a draft.
	const mac = stored(
		await create({
			keywords: { $draft: true, $seen: true },
			messageId: ["draft-1@kite.test"],
			textBody: [PLAIN_PART],
			htmlBody: [HTML_PART],
			bodyValues,
			attachments: [logo, report],
		}),
	);
	assert.deepEqual([mac.text, mac.html, mac.files], [TEXT, HTML, [LOGO_ROW, REPORT_ROW]]);
	for (const [name, body] of [
		["no body properties", {}],
		["empty lists", { textBody: [], htmlBody: [], attachments: [] }],
		["only empty strings", { bodyValues: { t: { value: "" }, h: { value: "" } } }],
		[
			"empty values",
			{ textBody: [PLAIN_PART], htmlBody: [HTML_PART], bodyValues: { t: { value: "" }, h: { value: "" } } },
		],
	]) {
		const { id: _id, ...draft } = stored(await create(body));
		assert.deepEqual(draft, { text: null, html: null, files: [] }, name);
	}
	// Next to a named part, a value no part names is left alone.
	assert.equal(stored(await create({ textBody: [PLAIN_PART], bodyValues })).html, null);
});

test("a file the HTML links to stays an attachment, and only a whole cid reference makes one inline", async (t) => {
	const { upload, create, stored } = await fixture(t);
	const { logo, report } = await files(upload);
	const html = '<img src="CID:logo%40kite"><img src="cid:12"><a href="cid:doc">report</a>';
	const draft = stored(
		await create({
			bodyStructure: multipart(
				"mixed",
				HTML_PART,
				{ ...logo, disposition: "attachment" },
				{ ...report, cid: "1" },
				{ ...report, cid: "doc", name: "linked.pdf" },
			),
			bodyValues: { h: { value: html } },
		}),
	);
	assert.deepEqual(draft.files, [
		["linked.pdf", "application/pdf", "attachment", "doc"],
		LOGO_ROW,
		["report.pdf", "application/pdf", "attachment", "1"],
	]);
});

test("a draft created with bodyStructure is sent with its text, HTML and files", async (t) => {
	const { upload, calls, email, count } = await fixture(t);
	const { logo, report } = await files(upload);
	const sent = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		assert.equal(String(url), "https://api.resend.com/emails");
		sent.push(JSON.parse(init.body));
		return Response.json({ id: "resend-1" });
	});
	const bodyStructure = multipart(
		"mixed",
		multipart("alternative", PLAIN_PART, multipart("related", HTML_PART, logo)),
		report,
	);
	const [[, created], [method, submitted]] = await calls([
		["Email/set", { accountId: "owner", create: { d: email({ bodyStructure, bodyValues }) } }, "c"],
		[
			"EmailSubmission/set",
			{ accountId: "owner", create: { s: { emailId: "#d", identityId: "mbx~owner@example.com" } } },
			"s",
		],
	]);
	assert.deepEqual(created.notCreated, {});
	assert.equal(method, "EmailSubmission/set", JSON.stringify(submitted));
	assert.deepEqual(submitted.notCreated, {}, JSON.stringify(submitted.notCreated));
	assert.equal(sent.length, 1);
	assert.equal(sent[0].text, TEXT);
	assert.equal(sent[0].html, HTML);
	assert.deepEqual(
		sent[0].attachments
			.map((file) => [file.filename, file.content_type, file.content_id ?? null, atob(file.content)])
			.sort(),
		[
			["logo.png", "image/png", "logo@kite", "png bytes"],
			["report.pdf", "application/pdf", null, "report bytes"],
		],
	);
	// The draft is gone and the sent copy remains.
	assert.equal(count("messages"), 1);
});
