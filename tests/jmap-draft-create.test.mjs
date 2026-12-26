import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bundleModules, root } from "./support/modules-bundle.mjs";

/**
 * `Email/set` create through the real JMAP processor on a migrated SQLite database (issue #673): what a draft holds
 * after a create with `bodyStructure` or with `textBody`, `htmlBody` and `attachments`, what a refused create leaves
 * behind (nothing), and that the text reaches the sending provider through `EmailSubmission/set`.
 */
const lib = await bundleModules(
	"kite-jmap-draft-create-",
	[
		["SqliteDatabase", "server/runtime/sqlite-database.ts"],
		["applyMigrations", "server/runtime/migrate.ts"],
		["FileBucket", "server/runtime/file-bucket.ts"],
		["getDb", "src/db/index.ts"],
		["processRequest", "src/lib/jmap/processor.ts"],
		["storeUpload", "src/lib/jmap/blobs.ts"],
	],
	// The processor reaches many gated utility files this test never calls; tests/jmap-draft-body-utils.test.mjs
	// covers the reader of a draft's body.
	{ sourcemap: false },
);

for (const level of ["info", "warn", "error"]) console[level] = () => {};

const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"];

async function fixture(t) {
	const database = new lib.SqliteDatabase(":memory:");
	const directory = mkdtempSync(join(tmpdir(), "kite-jmap-draft-"));
	t.after(() => {
		database.db.close();
		rmSync(directory, { recursive: true, force: true });
	});
	await lib.applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES
			('owner', 'owner@example.com', 'hash', 'Owner', 'admin', 1, 1),
			('other', 'other@example.com', 'hash', 'Other', 'user', 0, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, sending_enabled, created_at)
			VALUES ('domain-1', 'owner', 'example.com', 'zone-1', 'active', 'resend', 1, 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at)
			VALUES ('mbx', 'owner', 'domain-1', 'owner', 'personal', 1);
	`);
	const bucket = new lib.FileBucket(directory);
	const env = { DB: database, BUCKET: bucket, KITE_RUNTIME: "node", RESEND_API_KEY: "re_test_only" };
	const context = (userId) => ({
		env,
		db: lib.getDb(env),
		auth: {
			userId,
			email: `${userId}@example.com`,
			scopes: ["jmap"],
			mailboxIds: null,
			user: { id: userId, email: `${userId}@example.com`, role: userId === "owner" ? "admin" : "user" },
		},
		accountId: userId,
		origin: "https://kite.test",
		createdIds: {},
	});
	const ctx = context("owner");
	const upload = async (content, type, name, userId = "owner") =>
		(await lib.storeUpload(context(userId), new TextEncoder().encode(content).buffer, type, name)).blobId;
	const calls = async (methodCalls) => (await lib.processRequest(ctx, { using: USING, methodCalls })).methodResponses;
	const email = (body) => ({
		mailboxIds: { "mbx~drafts": true },
		from: [{ email: "owner@example.com" }],
		to: [{ email: "recipient@example.net" }],
		subject: "Draft",
		...body,
	});
	const create = async (body) => {
		const [[method, result]] = await calls([["Email/set", { accountId: "owner", create: { d: email(body) } }, "c"]]);
		assert.equal(method, "Email/set", JSON.stringify(result));
		return result;
	};
	const count = (table) => database.db.prepare(`SELECT count(*) AS total FROM ${table}`).get().total;
	const stored = (result) => {
		assert.deepEqual(result.notCreated, {});
		const id = result.created.d.id;
		const row = database.db.prepare("SELECT text_body AS text, html_body AS html FROM messages WHERE id = ?").get(id);
		const files = database.db
			.prepare(
				"SELECT filename, content_type, disposition, content_id FROM message_attachments WHERE message_id = ? ORDER BY filename",
			)
			.all(id)
			.map((file) => [file.filename, file.content_type, file.disposition, file.content_id]);
		return { id, text: row.text, html: row.html, files };
	};
	const objectKeys = async () => (await bucket.list()).objects.map((object) => object.key).sort();
	return { database, env, ctx, upload, calls, email, create, count, stored, objectKeys };
}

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
	const { env, database, upload, create, count, objectKeys } = await fixture(t);
	const { logo, report } = await files(upload);
	const theirs = await upload("theirs", "text/plain", "theirs.txt", "other");
	// An attachment of a message the account can read is no upload of it either. Written in the flat form, so the
	// setup does not depend on what is under test.
	const kept = await create({ textBody: [PLAIN_PART], bodyValues, attachments: [report] });
	const { id } = database.db.prepare("SELECT id FROM message_attachments WHERE message_id = ?").get(kept.created.d.id);
	const before = { messages: count("messages"), files: count("message_attachments"), objects: await objectKeys() };
	const untouched = async (name) =>
		assert.deepEqual(
			{ messages: count("messages"), files: count("message_attachments"), objects: await objectKeys() },
			before,
			name,
		);

	const missing = ["up~upl_missing", theirs, `att~${id}`, "up~../owner"];
	const notFound = await create({
		bodyStructure: multipart(
			"mixed",
			PLAIN_PART,
			report,
			...[...missing, missing[0]].map((blobId) => ({ type: "text/plain", blobId })),
		),
		bodyValues,
	});
	assert.deepEqual(notFound.notCreated.d, { type: "blobNotFound", notFound: missing });
	assert.deepEqual(notFound.created, {});
	await untouched("blobNotFound");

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

	// Too many files are refused before any upload is read.
	const reads = t.mock.method(env.BUCKET, "get");
	const many = await create({
		bodyStructure: multipart("mixed", PLAIN_PART, ...Array.from({ length: 11 }, () => report)),
		bodyValues,
	});
	assert.equal(many.notCreated.d?.type, "tooLarge");
	assert.equal(reads.mock.callCount(), 0);
	await untouched("eleven files");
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
