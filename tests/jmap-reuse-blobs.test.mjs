import assert from "node:assert/strict";
import test from "node:test";
import { draftFixture, lib } from "./support/jmap-draft.mjs";

/**
 * What another mail app sends over JMAP is kept or refused, through the real processor on a migrated SQLite database:
 * a draft that names the blobs of existing messages (forwarding, RFC 8620 §6), and an `Email/set` update of properties
 * that cannot change (RFC 8620 §5.3, RFC 8621 §4.1).
 */
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"];
/** The modules of an app token whose session offers urn:kite:app. */
const KITE_APP = { capabilities: { "urn:kite:app": {} }, methods: {}, call: async () => ({}) };
const PDF = "%PDF-1.7 the quarterly report\n".repeat(20);
const RAW = [
	"From: Maya <maya@example.net>",
	"To: member@example.com",
	"Subject: Report",
	"MIME-Version: 1.0",
	'Content-Type: multipart/mixed; boundary="b"',
	"",
	"--b",
	"Content-Type: text/plain",
	"",
	"See the report.",
	"--b",
	'Content-Type: application/pdf; name="report.pdf"',
	'Content-Disposition: attachment; filename="report.pdf"',
	"Content-Transfer-Encoding: base64",
	"",
	btoa(PDF).replace(/.{76}/g, "$&\r\n"),
	"--b--",
	"",
].join("\r\n");
const bytes = (text) => new TextEncoder().encode(text).buffer;

/**
 * `member` (no admin) owns `mbx-member` and has full access to the owner's `mbx-team`, never to the owner's `mbx`.
 * `receive` stores a received message with report.pdf: from the raw message as delivery does (`raw`), or as an object.
 */
async function fixture(t) {
	const base = await draftFixture(t);
	const { database, env, bucket } = base;
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at)
			VALUES ('member', 'member@example.com', 'hash', 'Member', 'user', 0, 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES
			('mbx-member', 'member', 'domain-1', 'member', 'personal', 1),
			('mbx-team', 'owner', 'domain-1', 'team', 'shared', 2);
		INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at)
			VALUES ('acc-1', 'mbx-team', 'member', 'full_access', 1);
	`);
	let counter = 0;
	const receive = async ({ mailbox = "mbx-member", user = "member", status = "received", raw = true, file } = {}) => {
		const id = `m-${++counter}`;
		const key = raw ? `inbound/${id}.eml` : null;
		database.db
			.prepare(
				`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, raw_r2_key, created_at)
				VALUES (?, ?, ?, ?, 'Maya <maya@example.net>', 'member@example.com', 'Report', 'See the report.', ?, ?, 1)`,
			)
			.run(id, user, mailbox, ["draft", "sent"].includes(status) ? "outbound" : "inbound", status, key);
		if (raw) await bucket.put(key, RAW);
		const files = file ? [file] : (await lib.parseRawMime(bytes(RAW))).attachments;
		const [stored] = await lib.storeMessageAttachments(env, id, files, {
			validate: false,
			...(raw ? { raw: { key, bytes: bytes(RAW), status } } : {}),
		});
		return { id, blobId: `att~${stored.id}`, r2Key: stored.r2Key, key };
	};
	const call = async (ctx, name, args, using = USING) => {
		const methodCalls = [[name, { accountId: ctx.accountId, ...args }, "c"]];
		const [[method, result]] = (await lib.processRequest(ctx, { using, methodCalls })).methodResponses;
		assert.equal(method, name, JSON.stringify(result));
		return result;
	};
	const member = base.context("member");
	const draft = (body) => ({
		mailboxIds: { "mbx-member~drafts": true },
		from: [{ email: "member@example.com" }],
		to: [{ email: "recipient@example.net" }],
		subject: "Fwd: Report",
		bodyValues: { t: { value: "Forwarded" } },
		...body,
	});
	const create = (body, ctx = member, using = USING) => call(ctx, "Email/set", { create: { d: draft(body) } }, using);
	const read = async (blobId, ctx = member) => {
		const blob = await lib.readBlob(ctx, blobId);
		return blob && new Response(blob.body).text();
	};
	const rows = (id) =>
		database.db
			.prepare(
				"SELECT id, filename, content_type AS type, disposition, content_id AS cid, r2_key AS r2Key FROM message_attachments WHERE message_id = ? ORDER BY rowid",
			)
			.all(id);
	const snapshot = async () => ({
		messages: base.count("messages"),
		files: base.count("message_attachments"),
		objects: await base.objectKeys(),
	});
	return { ...base, receive, call, member, draft, create, read, rows, snapshot };
}

/** The two forms a create may name its files in. */
const FORMS = [
	["attachments", (...files) => ({ textBody: [{ partId: "t", type: "text/plain" }], attachments: files })],
	[
		"bodyStructure",
		(...files) => ({
			bodyStructure: { type: "multipart/mixed", subParts: [{ partId: "t", type: "text/plain" }, ...files] },
		}),
	],
];

test("an attachment of a received message is forwarded by its blobId in both forms, up to the provider", async (t) => {
	const { receive, call, member, draft, create, rows, read } = await fixture(t);
	const sent = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		assert.equal(String(url), "https://api.resend.com/emails");
		sent.push(JSON.parse(init.body));
		return Response.json({ id: `resend-${sent.length}` });
	});
	const fromRaw = await receive();
	assert.match(fromRaw.r2Key, /^raw:/, "delivery keeps the file in the raw message");
	const fromObject = await receive({ raw: false });
	const upload = await lib.storeUpload(member, bytes("notes"), "text/plain", "notes.txt");
	for (const [form, body] of FORMS) {
		for (const [kind, original] of [
			["raw", fromRaw],
			["object", fromObject],
		]) {
			// The file's own name and type when the client gives none; in the client's order beside an upload.
			const result = await create(body({ blobId: original.blobId }, { blobId: upload.blobId }));
			assert.deepEqual(result.notCreated, {}, `${form} ${kind}`);
			const stored = rows(result.created.d.id);
			assert.deepEqual(
				stored.map((row) => [row.filename, row.type, row.disposition, row.cid]),
				[
					["report.pdf", "application/pdf", "attachment", null],
					["notes.txt", "text/plain", "attachment", null],
				],
				`${form} ${kind}`,
			);
			assert.equal(await read(`att~${stored[0].id}`), PDF);
			if (kind === "object") assert.equal(stored[0].r2Key, original.r2Key, "the stored object is shared, not copied");

			const submitted = await call(member, "EmailSubmission/set", {
				create: { s: { emailId: result.created.d.id, identityId: "mbx-member~member@example.com" } },
			});
			assert.deepEqual(submitted.notCreated, {}, JSON.stringify(submitted.notCreated));
			assert.deepEqual(
				sent.at(-1).attachments.map((file) => [file.filename, file.content_type, atob(file.content)]),
				[
					["report.pdf", "application/pdf", PDF],
					["notes.txt", "text/plain", "notes"],
				],
			);
			assert.equal(await read(original.blobId), PDF, "the original keeps its file once the draft was sent");
		}
	}
	// The client's own name, type and Content-ID win.
	const own = {
		blobId: fromObject.blobId,
		name: "Q3.pdf",
		type: "application/x-pdf",
		cid: "q3",
		disposition: "inline",
	};
	const renamed = await call(member, "Email/set", { create: { d: draft(FORMS[0][1](own)) } });
	const [row] = rows(renamed.created.d.id);
	assert.deepEqual([row.filename, row.type, row.disposition, row.cid], ["Q3.pdf", "application/x-pdf", "inline", "q3"]);
});

test("deleting the original or the forwarded draft leaves the other's file readable", async (t) => {
	const { receive, call, member, create, rows, read, objectKeys } = await fixture(t);
	for (const raw of [true, false]) {
		for (const first of ["original", "draft"]) {
			const original = await receive({ raw });
			const id = (await create(FORMS[0][1]({ blobId: original.blobId }))).created.d.id;
			const copy = `att~${rows(id)[0].id}`;
			const destroy = async (email) =>
				assert.deepEqual((await call(member, "Email/set", { destroy: [email] })).destroyed, [email]);
			if (first === "draft") {
				await destroy(id);
				assert.equal(await read(original.blobId), PDF, `raw ${raw}`);
				continue;
			}
			// To Trash, then for good.
			await destroy(original.id);
			await destroy(original.id);
			assert.equal(await read(original.blobId), null);
			assert.equal(await read(copy), PDF, `raw ${raw}`);
			const { r2Key } = rows(id)[0];
			await destroy(id);
			assert.ok(!(await objectKeys()).includes(r2Key), "the last message takes the object with it");
		}
	}
	// A new version of a draft names the files of the one it replaces, in one call.
	const original = await receive();
	const version = (await create(FORMS[0][1]({ blobId: original.blobId }))).created.d.id;
	const next = await call(member, "Email/set", {
		create: { d: { ...FORMS_DRAFT, attachments: [{ blobId: `att~${rows(version)[0].id}` }] } },
		destroy: [version],
	});
	assert.deepEqual([next.notCreated, next.destroyed], [{}, [version]]);
	assert.equal(await read(`att~${rows(next.created.d.id)[0].id}`), PDF);
});

const FORMS_DRAFT = { mailboxIds: { "mbx-member~drafts": true }, from: [{ email: "member@example.com" }] };

test("a blob the account may not read is refused as one that does not exist, with nothing left behind", async (t) => {
	const { receive, create, context, member, snapshot, read, database, upload } = await fixture(t);
	const readable = await receive();
	const team = await receive({ mailbox: "mbx-team", user: "owner" });
	const theirs = await receive({ mailbox: "mbx", user: "owner" });
	const held = await receive({ status: "screening" });
	const hidden = await receive({ mailbox: "mbx-team", user: "owner", status: "draft", raw: false });
	const lost = await receive({ raw: false });
	await member.env.BUCKET.delete(lost.r2Key);
	const theirUpload = await upload("theirs", "text/plain", "theirs.txt", "other");
	const before = await snapshot();
	const refusal = async (body, ctx) => {
		const result = await create(body, ctx, ctx?.modules ? [...USING, "urn:kite:app"] : USING);
		assert.deepEqual(result.created, {});
		assert.deepEqual(await snapshot(), before);
		return result.notCreated.d;
	};
	const app = {
		...member,
		auth: { ...member.auth, scopes: [], app: { keyId: "g", scopes: ["mail:read", "mail:send"] } },
	};
	const kite = { ...app, modules: KITE_APP };
	for (const [form, body] of FORMS) {
		for (const [name, blobIds, ctx] of [
			["no such attachment", ["att~att_none"]],
			["another user's attachment", [theirs.blobId]],
			["another user's message", [`msg~${theirs.id}`]],
			["another user's upload", [theirUpload]],
			["Screener mail", [held.blobId, `msg~${held.id}`]],
			["Screener mail, an app that reads it", [held.blobId], kite],
			["another user's draft in a shared mailbox", [hidden.blobId, `msg~${hidden.id}`]],
			[
				"a mailbox the key may not read",
				[team.blobId],
				{ ...member, auth: { ...member.auth, mailboxIds: ["mbx-member"] } },
			],
			["a file that is no longer stored", [lost.blobId]],
			["beside a readable one", [theirs.blobId, "att~att_none"]],
		]) {
			const files = [readable.blobId, ...blobIds].map((blobId) => ({ blobId }));
			const answer = await refusal(body(...files), ctx);
			assert.deepEqual(answer, { type: "blobNotFound", notFound: blobIds }, `${form}: ${name}`);
		}
	}
	// The same mailbox, read by who may: the member's own key and app reach the shared mailbox's file.
	for (const ctx of [context("member"), app])
		assert.deepEqual((await create(FORMS[0][1]({ blobId: team.blobId }), ctx)).notCreated, {});
	// Approved, the held mail's file can be forwarded.
	database.db.prepare("UPDATE messages SET status = 'received' WHERE id = ?").run(held.id);
	assert.deepEqual((await create(FORMS[0][1]({ blobId: held.blobId }))).notCreated, {});
	assert.equal(await read(readable.blobId), PDF);
});

test("too large, or failing while it is stored: refused before a read, or undone whole", async (t) => {
	const { receive, create, member, snapshot, database } = await fixture(t);
	const good = await receive({ raw: false });
	const large = await receive({ raw: false });
	const resize = (size) =>
		database.db.prepare("UPDATE message_attachments SET size = ? WHERE id = ?").run(size, large.blobId.slice(4));
	const before = await snapshot();
	const reads = t.mock.method(member.env.BUCKET, "get");
	for (const [name, size, files] of [
		["one file", 25_000_001, [large]],
		["together", 13_000_000, [large, large]],
	]) {
		resize(size);
		for (const [form, body] of FORMS) {
			const result = await create(body(...files.map(({ blobId }) => ({ blobId }))));
			assert.equal(result.notCreated.d?.type, "tooLarge", `${form}: ${name}`);
			assert.deepEqual(await snapshot(), before);
		}
	}
	// Even when the file is gone and would have to be repaired from its message first.
	const heads = t.mock.method(member.env.BUCKET, "head");
	assert.equal(
		(await create(FORMS[0][1]({ blobId: large.blobId }, { blobId: large.blobId }))).notCreated.d?.type,
		"tooLarge",
	);
	assert.equal(heads.mock.callCount(), 0);
	heads.mock.restore();
	assert.equal(reads.mock.callCount(), 0);
	reads.mock.restore();

	// Storage fails on the second file: the first and the draft go too.
	const upload = await lib.storeUpload(member, bytes("notes"), "text/plain", "notes.txt");
	const start = await snapshot();
	const put = t.mock.method(member.env.BUCKET, "put", async () => {
		throw new Error("storage is down: secret detail");
	});
	const failed = await create(FORMS[0][1]({ blobId: good.blobId }, { blobId: upload.blobId }));
	assert.deepEqual(failed.notCreated.d, { type: "serverFail", description: "The draft could not be saved" });
	put.mock.restore();
	assert.deepEqual(await snapshot(), start);
	// The upload goes away between the check and the read.
	const get = t.mock.method(member.env.BUCKET, "get", async () => null);
	const gone = await create(FORMS[1][1]({ blobId: good.blobId }, { blobId: upload.blobId }));
	get.mock.restore();
	assert.deepEqual(gone.notCreated.d, { type: "blobNotFound", notFound: [upload.blobId] });
	assert.deepEqual(await snapshot(), start);
});

test("a whole received message is attached as message/rfc822; one Kite keeps no exact copy of is refused", async (t) => {
	const { receive, create, rows, read, snapshot, call, member } = await fixture(t);
	const original = await receive();
	const [{ blobId }] = (await call(member, "Email/get", { ids: [original.id], properties: ["blobId"] })).list;
	for (const [form, body] of FORMS) {
		const result = await create(body({ blobId, type: "message/rfc822", name: "Report.eml" }));
		assert.deepEqual(result.notCreated, {}, form);
		const [row] = rows(result.created.d.id);
		assert.deepEqual([row.filename, row.type], ["Report.eml", "message/rfc822"]);
		assert.equal(await read(`att~${row.id}`), RAW);
	}
	const sentMail = await receive({ status: "sent", raw: false });
	const before = await snapshot();
	for (const [form, body] of FORMS) {
		const { d } = (await create(body({ blobId: `msg~${sentMail.id}` }))).notCreated;
		assert.deepEqual([d?.type, d?.properties], ["invalidProperties", [form]]);
		assert.match(d.description, /no complete copy/);
		assert.deepEqual(await snapshot(), before);
	}
});

test("a received file whose type holds a control character is forwarded as plain bytes", async (t) => {
	const { receive, create, rows } = await fixture(t);
	const file = { filename: "a.bin", type: "application/x\tX-Injected: 1", content: bytes("abc") };
	const original = await receive({ raw: false, file });
	const result = await create(FORMS[0][1]({ blobId: original.blobId }));
	assert.equal(rows(result.created.d.id)[0].type, "application/octet-stream");
});

test("an update of a property that cannot change is refused and writes nothing", async (t) => {
	const { receive, call, member, database } = await fixture(t);
	const { id } = await receive();
	const row = () => database.db.prepare("SELECT * FROM messages WHERE id = ?").get(id);
	const before = row();
	const update = (patch, ctx = member) => call(ctx, "Email/set", { update: { [id]: patch } });
	for (const [patch, properties] of [
		[{ subject: "Changed" }, ["subject"]],
		[{ "keywords/$flagged": true, subject: "Changed" }, ["subject"]],
		[{ mailboxIds: { "mbx-member~archive": true }, textBody: [], to: null }, ["textBody", "to"]],
		[{ bodyValues: { 1: { value: "Other" } } }, ["bodyValues"]],
		[{ "bodyValues/1/value": "Other" }, ["bodyValues"]],
		[{ attachments: [] }, ["attachments"]],
		[{ "header:Subject:asText": "Changed" }, ["header:Subject:asText"]],
		[{ receivedAt: "2020-01-01T00:00:00Z", madeUp: 1 }, ["receivedAt", "madeUp"]],
		[{ "kite:snoozedUntil": null }, ["kite:snoozedUntil"]],
		[{ keywords: ["$seen"] }, ["keywords"]],
		[{ mailboxIds: null }, ["mailboxIds"]],
	]) {
		const { updated, notUpdated } = await update(patch);
		assert.deepEqual(updated, {}, JSON.stringify(patch));
		assert.deepEqual([notUpdated[id].type, notUpdated[id].properties], ["invalidProperties", properties]);
		assert.deepEqual(row(), before);
	}
	const both = await update({ mailboxIds: { "mbx-member~inbox": true }, "mailboxIds/mbx-member~0archive": true });
	assert.equal(both.notUpdated[id].type, "invalidPatch");
	assert.deepEqual(row(), before);
});

test("the whole email sent back with a new keyword, a flag, a move and a snooze still work", async (t) => {
	const { receive, call, member, database } = await fixture(t);
	const { id } = await receive();
	const row = () =>
		database.db.prepare("SELECT read, starred, status, snoozed_until FROM messages WHERE id = ?").get(id);
	const update = async (patch, ctx = member, using = USING) => {
		const result = await call(ctx, "Email/set", { update: { [id]: patch } }, using);
		assert.deepEqual([result.updated, result.notUpdated], [{ [id]: null }, {}], JSON.stringify(result.notUpdated));
	};
	for (const args of [{}, { fetchAllBodyValues: true }]) {
		const [email] = (await call(member, "Email/get", { ids: [id], ...args })).list;
		await update({ ...email, keywords: { $flagged: true } });
		assert.deepEqual([row().read, row().starred], [0, 1]);
		await update({ keywords: null });
		assert.equal(row().starred, 0, "null sets the default, no keywords");
	}
	const [header] = (await call(member, "Email/get", { ids: [id], properties: ["header:Subject:asText"] })).list;
	await update({ "header:Subject:asText": header["header:Subject:asText"], "keywords/$seen": true });
	assert.equal(row().read, 1);
	await update({ "keywords/$seen": null });
	assert.equal(row().read, 0);
	// Answered as before: Kite keeps no such keyword.
	await update({ "keywords/$answered": true });
	await update({ mailboxIds: { "mbx-member~archive": true } });
	assert.equal(row().status, "archived");
	await update({ "mailboxIds/mbx-member~0archive": null, "mailboxIds/mbx-member~0inbox": true });
	assert.equal(row().status, "received");
	const app = {
		...member,
		auth: { ...member.auth, scopes: [], app: { keyId: "g", scopes: ["mail:read", "mail:organize", "mail:send"] } },
		modules: KITE_APP,
	};
	// A path, or a kite: property, with the value it has.
	await update({ "bodyValues/1/value": "See the report.", "keywords/$seen": true });
	assert.equal(row().read, 1);
	const withKite = [...USING, "urn:kite:app"];
	const kiteProperties = ["kite:authWarning", "kite:attachmentRisk", "kite:snoozedUntil", "kite:noteCount"];
	const [seen] = (await call(app, "Email/get", { ids: [id], properties: kiteProperties }, withKite)).list;
	assert.equal(seen["kite:noteCount"], 0);
	await update({ ...seen, "keywords/$seen": null }, app, withKite);
	assert.equal(row().read, 0);
	const changed = { "kite:noteCount": 3, "keywords/$seen": true };
	const refused = await call(app, "Email/set", { update: { [id]: changed } }, withKite);
	assert.deepEqual(refused.notUpdated[id].properties, ["kite:noteCount"]);
	assert.equal(row().read, 0);
	const until = new Date(Math.floor(Date.now() / 1000) * 1000 + 86_400_000);
	await update({ "kite:snoozedUntil": until.toISOString() }, app, [...USING, "urn:kite:app"]);
	assert.equal(row().snoozed_until, until.getTime() / 1000);
});

/** A message another app uploads to import: its HTML, then the parts beside it. */
const mime = (html, parts, type = "multipart/related") =>
	[
		"From: Member <member@example.com>",
		"To: recipient@example.net",
		"Subject: Imported",
		"MIME-Version: 1.0",
		`Content-Type: ${type}; boundary="r"`,
		"",
		"--r",
		"Content-Type: text/html; charset=utf-8",
		"",
		html,
		...parts.flatMap((part) => ["--r", ...part]),
		"--r--",
		"",
	].join("\r\n");
const image = (...headers) => [
	"Content-Type: image/png",
	...headers,
	"Content-Transfer-Encoding: base64",
	"",
	btoa("png"),
];
const picture = (contentId) => image(`Content-ID: ${contentId}`, 'Content-Disposition: inline; filename="p.png"');

/** A message with its own picture, to attach to another. */
const ATTACHED = mime("<p>Inside</p>", [picture("<in@x>")])
	.replace('boundary="r"', 'boundary="in"')
	.replaceAll("--r", "--in");

/** Drafts another app wrote: by `Email/set` (`cid` of the one file beside the HTML) or by `Email/import` (`raw`). */
const OWN_DRAFTS = [
	["the Content-ID in capitals", { html: '<img src="cid:PLAN@x">', cid: "plan@x" }],
	["only the domain in capitals", { html: '<img src="cid:plan@X">', cid: "plan@x" }],
	["an import in capitals", { raw: mime('<img src="cid:LOGO@x">', [picture("<logo@x>")]) }],
	["a srcset that names the file", { html: '<img src="cid:gone@x" srcset="cid:plan@x 1x">', cid: "plan@x" }],
	[
		"a picture source that names the file",
		{ html: '<picture><source srcset="cid:plan@x"><img src="cid:gone@x"></picture>', cid: "plan@x" },
	],
	["angle brackets in the reference", { html: '<img src="cid:<plan@x>">', cid: "plan@x" }],
	["encoded angle brackets", { html: '<img src="cid:%3Cplan@x%3E">', cid: "plan@x" }],
	["a percent sign in the file's Content-ID", { html: '<img src="cid:plan@x">', cid: "plan%40x" }],
	["a comment after the Content-ID", { raw: mime('<img src="cid:logo@x">', [picture("<logo@x> (Logo)")]) }],
	["a file named by its file name", { html: '<img src="cid:p.png">' }],
	[
		"a part with only a Content-Location",
		{ raw: mime('<img src="cid:logo.png">', [image("Content-Location: logo.png")]) },
	],
	[
		"a picture inside an attached message",
		{ raw: mime('<img src="cid:in@x">', [["Content-Type: message/rfc822", "", ATTACHED]], "multipart/mixed") },
	],
	[
		"a signed message",
		{
			raw: mime(
				'<p>Signed</p><img src="cid:gone@x">',
				[["Content-Type: application/pgp-signature", "", "-----BEGIN PGP SIGNATURE-----"]],
				'multipart/signed; protocol="application/pgp-signature"',
			),
		},
	],
];

test("a draft another app wrote is submitted with its HTML exactly, whatever its pictures name", async (t) => {
	const { call, member, create, database } = await fixture(t);
	const sent = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		sent.push(JSON.parse(init.body));
		return Response.json({ id: `resend-${sent.length}` });
	});
	const upload = await lib.storeUpload(member, bytes("png"), "image/png", "p.png");
	const written = async ({ html, cid, raw }) => {
		if (!raw) {
			const file = { blobId: upload.blobId, type: "image/png", name: "p.png", cid, disposition: "inline" };
			const body = { htmlBody: [{ partId: "t", type: "text/html" }], bodyValues: { t: { value: html } } };
			const result = await create({ ...body, attachments: [file] });
			assert.deepEqual(result.notCreated, {});
			return result.created.d.id;
		}
		const { blobId } = await lib.storeUpload(member, bytes(raw), "message/rfc822", "mail.eml");
		const emails = { i: { blobId, mailboxIds: { "mbx-member~drafts": true } } };
		const result = await call(member, "Email/import", { emails });
		assert.deepEqual(result.notCreated, {});
		return result.created.i.id;
	};

	for (const [name, source] of OWN_DRAFTS)
		await t.test(name, async () => {
			const id = await written(source);
			const { html } = database.db.prepare("SELECT html_body AS html FROM messages WHERE id = ?").get(id);
			assert.match(html, /<img /);
			const submitted = await call(member, "EmailSubmission/set", {
				create: { s: { emailId: id, identityId: "mbx-member~member@example.com" } },
			});
			assert.deepEqual(submitted.notCreated, {}, JSON.stringify(submitted.notCreated));
			assert.equal(sent.at(-1).html, html);
		});
});
