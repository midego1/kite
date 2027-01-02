import assert from "node:assert/strict";
import test from "node:test";
import { draftFixture, lib } from "./support/jmap-draft.mjs";

/**
 * What an `Email/set` create says besides its body, through the real processor on a migrated SQLite database: each
 * property is kept, refused by name or on the list of docs/api.md of what is accepted without being kept; and a
 * refused create never costs the draft it was to replace.
 */
const ACCOUNT = { accountId: "owner" };
const BODY = { textBody: [{ partId: "t", type: "text/plain" }], bodyValues: { t: { value: "hi" } } };
const GONE = { blobId: "up~upl_gone" };

async function fixture(t) {
	const base = await draftFixture(t);
	const { calls, create, count, database, ctx, email } = base;
	const set = async (args) => {
		const [[method, result]] = await calls([["Email/set", { ...ACCOUNT, ...args }, "s"]]);
		assert.equal(method, "Email/set", JSON.stringify(result));
		return result;
	};
	const get = async (id, args = {}) =>
		(await calls([["Email/get", { ...ACCOUNT, ids: [id], ...args }, "g"]]))[0][1].list[0];
	/** The draft a create makes, as Email/get answers it. */
	const kept = async (body) => {
		const result = await create({ ...BODY, ...body });
		assert.deepEqual(result.notCreated, {}, JSON.stringify(body));
		return get(result.created.d.id);
	};
	/** A create that is refused on exactly `properties` and saves nothing. */
	const refused = async (body, properties) => {
		const before = count("messages");
		const { d } = (await create({ ...BODY, ...body })).notCreated;
		assert.deepEqual([d?.type, d?.properties], ["invalidProperties", properties], JSON.stringify(body));
		assert.equal(count("messages"), before);
	};
	const received = (id) =>
		database.db
			.prepare(
				`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, created_at)
				VALUES (?, 'owner', 'mbx', 'inbound', 'Maya <maya@example.net>', 'owner@example.com', 'Report', 'See it', 'received', 1)`,
			)
			.run(id);
	const file = async (blobId) => {
		const blob = await lib.readBlob(ctx, blobId);
		return blob && new Response(blob.body).text();
	};
	return { ...base, set, get, kept, refused, received, file, draft: (body) => email({ ...BODY, ...body }) };
}

test("a refused create keeps the drafts the same call would destroy, and only those", async (t) => {
	const { upload, set, get, received, file, draft } = await fixture(t);
	received("m-1");
	const attachments = [{ blobId: await upload("the report", "text/plain", "report.txt") }];
	const old = (await set({ create: { d: draft({ subject: "Old", attachments }) } })).created.d.id;
	const result = await set({
		create: { good: draft({ subject: "Good" }), d: draft({ subject: "New", attachments: [GONE] }) },
		destroy: [old, "m-1", "msg_none"],
	});
	assert.deepEqual(result.notCreated, { d: { type: "blobNotFound", notFound: [GONE.blobId] } });
	assert.deepEqual(Object.keys(result.created), ["good"]);
	assert.deepEqual(result.destroyed, ["m-1"], "mail that is no draft goes to Trash as before");
	assert.deepEqual(Object.keys(result.notDestroyed), [old, "msg_none"]);
	assert.equal(result.notDestroyed.msg_none.type, "notFound");
	assert.equal(result.notDestroyed[old].type, "forbidden");
	assert.match(result.notDestroyed[old].description, /draft was kept because a create in the same call was refused/);
	const email = await get(old, { fetchAllBodyValues: true });
	assert.deepEqual([email.subject, email.bodyValues["1"].value], ["Old", "hi"]);
	assert.equal(await file(email.attachments[0].blobId), "the report");

	// Whatever the client calls the create: JSON.parse makes this an own property, as a request's body does.
	const create = JSON.parse(`{"__proto__":${JSON.stringify(draft({ attachments: [GONE] }))}}`);
	const odd = await set({ create, destroy: [old] });
	assert.deepEqual(Object.keys(odd.notCreated), ["__proto__"]);
	assert.deepEqual([odd.destroyed, Object.keys(odd.notDestroyed)], [[], [old]]);

	// A create under such an id that succeeds is answered too.
	const made = await set({ create: JSON.parse(`{"__proto__":${JSON.stringify(draft({ subject: "Odd" }))}}`) });
	assert.deepEqual([Object.keys(made.created), made.notCreated], [["__proto__"], {}]);
	const [[, { id: oddId }]] = Object.entries(made.created);
	assert.equal((await get(oddId)).subject, "Odd");

	// When the create succeeds the old version goes.
	const replaced = await set({ create: { d: draft({ subject: "New" }) }, destroy: [old] });
	assert.deepEqual([replaced.notCreated, replaced.destroyed, replaced.notDestroyed], [{}, [old], {}]);
	assert.equal(await get(old), undefined);
});

test("$flagged is kept from a create's keywords, and a draft is always $seen", async (t) => {
	const { kept } = await fixture(t);
	const flagged = { $draft: true, $seen: true, $flagged: true };
	assert.deepEqual((await kept({ keywords: flagged })).keywords, flagged);
	for (const keywords of [undefined, null, {}, { $draft: true }, { $seen: true, $flagged: false }, { $answered: true }])
		assert.deepEqual((await kept({ keywords })).keywords, { $draft: true, $seen: true }, JSON.stringify(keywords));
});

test("a wrongly typed subject or address list is refused by name", async (t) => {
	const { kept, refused } = await fixture(t);
	for (const subject of [7, ["Report"], { value: "Report" }]) await refused({ subject }, ["subject"]);
	for (const property of ["to", "cc", "bcc", "from"])
		for (const value of [
			"a@example.net",
			{ email: "a@example.net" },
			["a@example.net"],
			[null],
			[{ name: "Ann" }],
			[{ name: "Ann", email: "" }],
			[{ name: 1, email: "a@example.net" }],
		])
			await refused({ [property]: value }, [property]);
	const email = await kept({
		subject: null,
		to: [{ name: "Ann, B.", email: "a@example.net" }, { email: "b@example.net" }, { name: "", email: "" }],
		cc: null,
		bcc: [],
	});
	assert.deepEqual(
		[email.subject, email.to, email.cc, email.bcc],
		[
			null,
			[
				{ name: "Ann, B.", email: "a@example.net" },
				{ name: null, email: "b@example.net" },
			],
			null,
			null,
		],
	);
});

test("a second From address is refused", async (t) => {
	const { refused } = await fixture(t);
	await refused({ from: [{ email: "owner@example.com" }, { email: "second@example.com" }] }, ["from"]);
	for (const from of [undefined, null, []]) await refused({ from }, ["from"]);
});

test("a Reply-To is refused unless it is the From address", async (t) => {
	const { kept, refused } = await fixture(t);
	const own = { name: "Owner", email: "Owner@Example.com" };
	for (const replyTo of [
		[{ email: "else@example.net" }],
		[own, { email: "else@example.net" }],
		"owner@example.com",
		[{ name: "Owner" }],
	])
		await refused({ replyTo }, ["replyTo"]);
	for (const replyTo of [undefined, null, [], [own]]) await kept({ replyTo });
});

test("a header: form Kite cannot read whole is refused, and other headers still save", async (t) => {
	const { kept, refused } = await fixture(t);
	for (const name of ["From", "To", "Cc", "Bcc", "Reply-To", "REPLY-TO"])
		for (const form of ["", ":asRaw", ":asText", ":asGroupedAddresses"]) {
			await refused({ [`header:${name}${form}`]: "owner@example.com" }, [`header:${name}${form}`]);
			for (const nothing of [null, "", []]) await kept({ [`header:${name}${form}`]: nothing });
		}
	for (const key of ["To:asAddresses:all", "Subject:all", "Subject:asRaw:all", "In-Reply-To:asMessageIds:all"]) {
		await refused({ [`header:${key}`]: [" x"] }, [`header:${key}`]);
		await kept({ [`header:${key}`]: null });
	}
	await refused({ "header:Subject:asDate": "x" }, ["header:Subject:asDate"]);
	await refused({ "header:To": "a@example.net", "header:Cc": "b@example.net" }, ["header:To", "header:Cc"]);
	const email = await kept({
		subject: "Kept",
		"header:X-Mailer:asText": "Mail App 1.0",
		"header:User-Agent:asText": "Mail App 1.0",
		"header:Subject:asText": null,
		headers: [{ name: "X-Mailer", value: "Mail App 1.0" }],
		sender: [{ email: "owner@example.com" }],
		sentAt: "2026-01-02T03:04:05Z",
		receivedAt: "2026-01-02T03:04:05Z",
		inReplyTo: ["first@example.net", "second@example.net"],
		messageId: ["not an id"],
		madeUp: true,
	});
	assert.deepEqual([email.subject, email.inReplyTo, email.messageId], ["Kept", ["first@example.net"], null]);
});

test("the asMessageIds forms of In-Reply-To, References and Message-ID are read as the property", async (t) => {
	const { create, database, get, kept, received, refused } = await fixture(t);
	received("m-1");
	database.db.exec("UPDATE messages SET provider_message_id = '<x@y>', thread_id = 'thr-1' WHERE id = 'm-1'");
	const row = async (body) => {
		const result = await create({ ...BODY, ...body });
		assert.deepEqual(result.notCreated, {}, JSON.stringify(body));
		return {
			...database.db
				.prepare(
					`SELECT in_reply_to AS parent, references_header AS chain, thread_id AS thread, provider_message_id AS own
					FROM messages WHERE id = ?`,
				)
				.get(result.created.d.id),
		};
	};
	const [parent, chain, own] = ["In-Reply-To", "References", "Message-ID"].map((n) => `header:${n}:asMessageIds`);
	const reply = { parent: "x@y", chain: "a@y x@y", thread: "thr-1", own: "<own@kite>" };
	const properties = { inReplyTo: ["x@y"], references: ["a@y", "x@y"], messageId: ["own@kite"] };
	const headers = { [parent]: ["x@y"], [chain]: ["a@y", "x@y"], [own]: ["own@kite"] };
	assert.deepEqual(await row(properties), reply);
	assert.deepEqual(await row(headers), reply);
	assert.deepEqual(await row({ [parent.toLowerCase()]: ["x@y"] }), { ...reply, chain: null, own: null });
	assert.deepEqual(await row({ [chain]: ["x@y"] }), { parent: null, chain: "x@y", thread: "thr-1", own: null });
	// Given both ways: the same ids are fine and null gives nothing, whichever of the two it is.
	assert.deepEqual(await row({ ...headers, ...properties }), reply);
	const nothing = (keys) => Object.fromEntries(keys.map((key) => [key, null]));
	assert.deepEqual(await row({ ...headers, ...nothing(Object.keys(properties)) }), reply);
	assert.deepEqual(await row({ ...properties, ...nothing(Object.keys(headers)) }), reply);
	for (const [property, header] of [
		["inReplyTo", parent],
		["references", chain],
		["messageId", own],
	]) {
		await refused({ [property]: ["x@y"], [header]: ["z@y"] }, [property, header]);
		await refused({ [header]: ["x@y"], [property]: ["x@y", "z@y"] }, [header, property]);
	}
	const { id } = await kept(headers);
	assert.deepEqual((await get(id)).references, ["a@y", "x@y"]);
});

test("raw and asText In-Reply-To, References and Message-ID are read as the ids in them", async (t) => {
	const { kept, refused } = await fixture(t);
	const ids = async (body) => {
		const { inReplyTo, references, messageId } = await kept(body);
		return [inReplyTo, references, messageId];
	};
	for (const form of ["", ":asRaw", ":asText"]) {
		const [parent, chain, own] = ["In-Reply-To", "references", "Message-ID"].map((name) => `header:${name}${form}`);
		assert.deepEqual(await ids({ [parent]: " <x@y>", [chain]: " <a@y>\r\n <x@y>", [own]: "<own@kite>" }), [
			["x@y"],
			["a@y", "x@y"],
			["own@kite"],
		]);
		// The same ids beside the property are fine; others are refused.
		assert.deepEqual(await ids({ [parent]: "<x@y>", inReplyTo: ["x@y"] }), [["x@y"], null, null]);
		await refused({ inReplyTo: ["x@y"], [parent]: "<z@y>" }, ["inReplyTo", parent]);
		await refused({ [chain]: "<x@y> <a@y>", references: ["a@y", "x@y"] }, [chain, "references"]);
		// A value without an id gives nothing, as null does.
		for (const nothing of [null, "", "x@y", "your mail of Monday"]) {
			assert.deepEqual(await ids({ [parent]: nothing, [chain]: nothing }), [null, null, null]);
			assert.deepEqual(await ids({ [parent]: nothing, inReplyTo: ["x@y"] }), [["x@y"], null, null]);
		}
	}
	assert.deepEqual(await ids({ "header:Message-ID:asDate": "x" }), [null, null, null], "Message-ID is never refused");
});

test("raw and asText Subject are read as the subject", async (t) => {
	const { create, database, kept, refused } = await fixture(t);
	const subject = async (body) => (await kept({ subject: undefined, ...body })).subject;
	for (const [given, text, raw = text] of [
		["Report", "Report"],
		[" Report on\r\n this week ", "Report on this week"],
		["=?utf-8?B?w5xiZXJibGljaw==?= today", "=?utf-8?B?w5xiZXJibGljaw==?= today", "Überblick today"],
		["=?utf-8?Q?=C3=9Cber?=\r\n =?utf-8?Q?blick?=", "=?utf-8?Q?=C3=9Cber?= =?utf-8?Q?blick?=", "Überblick"],
		["=?no-such-charset?Q?x?=", "=?no-such-charset?Q?x?="],
	]) {
		assert.equal(await subject({ "header:Subject:asText": given }), text);
		for (const key of ["header:Subject", "header:subject:asRaw"]) assert.equal(await subject({ [key]: given }), raw);
	}
	assert.equal(await subject({ subject: "Report", "header:Subject": " Report" }), "Report");
	assert.equal(await subject({ subject: "Report", "header:Subject": "" }), "Report");
	assert.equal(await subject({ subject: "", "header:Subject": "Report" }), "Report");
	await refused({ subject: "Report", "header:Subject": "Else" }, ["subject", "header:Subject"]);
	await refused({ subject: undefined, "header:Subject": 7 }, ["header:Subject"]);
	const { id } = (await create({ ...BODY, subject: undefined, "header:Subject": " " })).created.d;
	const row = database.db.prepare("SELECT subject FROM messages WHERE id = ?").get(id);
	assert.equal(row.subject, null, "a blank header is no subject, so the mail is sent as one without");
});

test("asAddresses forms are read as the property, and an empty list beside a filled one gives nothing", async (t) => {
	const { kept, refused } = await fixture(t);
	const [ann, bob] = [
		{ name: "Ann", email: "ann@example.net" },
		{ name: null, email: "bob@example.net" },
	];
	const own = { name: null, email: "owner@example.com" };
	const email = await kept({
		from: undefined,
		to: undefined,
		"header:From:asAddresses": [own],
		"header:To:asAddresses": [ann, bob],
		"header:cc:asAddresses": [bob],
		"header:Bcc:asAddresses": [ann],
		"header:Reply-To:asAddresses": [own],
	});
	assert.deepEqual([email.to, email.cc, email.bcc], [[ann, bob], [bob], [ann]]);
	const key = "header:To:asAddresses";
	for (const body of [
		{ to: [ann], [key]: [ann] },
		{ to: [], [key]: [ann] },
		{ to: [ann], [key]: [] },
	])
		assert.deepEqual((await kept(body)).to, [ann]);
	assert.deepEqual((await kept({ references: [], "header:References:asMessageIds": ["x@y"] })).references, ["x@y"]);
	assert.deepEqual((await kept({ references: ["x@y"], "header:References:asMessageIds": [] })).references, ["x@y"]);
	await refused({ to: [ann], [key]: [ann, bob] }, ["to", key]);
	await refused({ to: [ann], [key]: "bob@example.net" }, ["to", key]);
	await refused({ to: undefined, [key]: "bob@example.net" }, [key]);
	await refused({ from: undefined, "header:From:asAddresses": [own, ann] }, ["header:From:asAddresses"]);
	await refused({ "header:Reply-To:asAddresses": [ann] }, ["header:Reply-To:asAddresses"]);
});

/**
 * Makes every statement `matching` finds fail with `message` when it runs, alone (Drizzle then wraps the error in one
 * that repeats the SQL and its bound values) or in a batch; and collects what is logged.
 */
function failStatement(t, env, matching, message) {
	const prepare = env.DB.prepare.bind(env.DB);
	const fail = () => Promise.reject(new Error(message));
	const runSync = () => {
		throw new Error(message);
	};
	const failing = { bind: () => failing, run: fail, all: fail, raw: fail, first: fail, runSync };
	t.mock.method(env.DB, "prepare", (sql) => (matching.test(sql) ? failing : prepare(sql)));
	return t.mock.method(console, "error", () => {}).mock;
}

test("a failing query while the sender is checked answers serverFail without its SQL, and is logged", async (t) => {
	const { env, create, count } = await fixture(t);
	const stranger = (await create({ ...BODY, from: [{ email: "else@example.net" }] })).notCreated.d;
	assert.deepEqual(stranger, {
		type: "forbidden",
		description: "Sender address does not match the selected mailbox",
	});
	const log = failStatement(t, env, /inner join "domains".*where "mailboxes"."id" = \?/is, "D1_ERROR: secret detail");
	assert.deepEqual((await create(BODY)).notCreated.d, {
		type: "serverFail",
		description: "The draft could not be saved",
	});
	assert.equal(log.callCount(), 1);
	assert.equal(count("messages"), 0);
});

test("a subject that quotes the size error does not turn another failure into tooLarge", async (t) => {
	const { env, create } = await fixture(t);
	const log = failStatement(t, env, /^insert into "messages"/i, "D1_ERROR: Network connection lost.");
	const { d } = (await create({ ...BODY, subject: "string or blob too big: SQLITE_TOOBIG" })).notCreated;
	assert.equal(d.type, "serverFail");
	assert.equal(log.callCount(), 1);
	assert.match(String(log.calls[0].arguments[1]), /Network connection lost/);
});

test("a create the database refuses leaves the others of its call answered", async (t) => {
	const { env, set, count, draft } = await fixture(t);
	const prepare = env.DB.prepare.bind(env.DB);
	const failure = { inserts: 0, message: "" };
	t.mock.method(env.DB, "prepare", (sql) => {
		if (/^insert into "messages"/i.test(sql) && ++failure.inserts === 2) throw new Error(failure.message);
		return prepare(sql);
	});
	for (const [message, expected] of [
		["D1_ERROR: string or blob too big: SQLITE_TOOBIG", "tooLarge"],
		["D1_ERROR: secret detail", "serverFail"],
	]) {
		Object.assign(failure, { inserts: 0, message });
		const before = count("messages");
		const result = await set({ create: { a: draft(), b: draft(), c: draft() } });
		assert.deepEqual(Object.keys(result.created), ["a", "c"]);
		assert.equal(result.notCreated.b.type, expected);
		assert.doesNotMatch(result.notCreated.b.description, /D1|SQL|secret/);
		assert.equal(count("messages"), before + 2);
	}
});

test("the file part Email/get gives for a received file can be sent back, whatever its sender put in it", async (t) => {
	const { env, database, received, get, create, file } = await fixture(t);
	received("m-1");
	const content = new TextEncoder().encode("abc").buffer;
	const stored = { filename: "a.bin", type: "application/x\tX-Injected: 1", content, contentId: "a\tb@kite" };
	await lib.storeMessageAttachments(env, "m-1", [stored], { validate: false });
	database.db.prepare("UPDATE message_attachments SET filename = ?").run("a\u0001.bin");
	const [part] = (await get("m-1")).attachments;
	assert.deepEqual([part.name, part.type, part.cid], ["a\u0001.bin", stored.type, "a\tb@kite"]);
	for (const body of [
		{ attachments: [part] },
		{ textBody: undefined, bodyStructure: { type: "multipart/mixed", subParts: [BODY.textBody[0], part] } },
	]) {
		const result = await create({ ...BODY, ...body });
		assert.deepEqual(result.notCreated, {});
		const [copy] = (await get(result.created.d.id)).attachments;
		assert.deepEqual([copy.name, copy.type, copy.cid], ["a.bin", "application/octet-stream", "ab@kite"]);
		assert.equal(await file(copy.blobId), "abc");
	}
});

test("an update accepts an unchanged body value without its flags", async (t) => {
	const { create, set, get } = await fixture(t);
	const { id } = (await create(BODY)).created.d;
	const update = (patch) => set({ update: { [id]: patch } });
	for (const [index, patch] of [
		{ bodyValues: { 1: { value: "hi" } } },
		{ bodyValues: { 1: { value: "hi", isTruncated: false } } },
		{ "bodyValues/1": { value: "hi" } },
	].entries()) {
		const flagged = index % 2 === 0;
		const result = await update({ ...patch, "keywords/$flagged": flagged });
		assert.deepEqual([result.updated, result.notUpdated], [{ [id]: null }, {}], JSON.stringify(patch));
		assert.equal((await get(id)).keywords.$flagged ?? false, flagged);
	}
	for (const patch of [
		{ bodyValues: { 1: { value: "ho" } } },
		{ bodyValues: { 1: { value: "hi", isTruncated: true } } },
		{ "bodyValues/1": { value: "ho" } },
		{ bodyValues: [] },
	])
		assert.deepEqual((await update(patch)).notUpdated[id]?.properties, ["bodyValues"], JSON.stringify(patch));
});

test("a downloaded draft does not carry the composer's mark of a text-only quote", async (t) => {
	const { database, get, file } = await fixture(t);
	const quote =
		'<div data-kite-text-only="reply-m-1" data-kite-text-only-as="1a2b3c"><blockquote>See it</blockquote></div>';
	database.db
		.prepare(
			`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, html_body, status, created_at)
				VALUES ('marked', 'owner', 'mbx', 'outbound', 'owner@example.com', 'maya@example.net', 'Re: Report', ?, 'draft', 1)`,
		)
		.run(quote);
	const downloaded = await file((await get("marked")).blobId);
	assert.match(downloaded, /<blockquote>See it<\/blockquote>/);
	assert.doesNotMatch(downloaded, /data-kite-text-only/);
});
