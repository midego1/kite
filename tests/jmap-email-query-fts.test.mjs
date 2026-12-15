import assert from "node:assert/strict";
import test from "node:test";
import { jmap, jmapContext, limitBoundParameters } from "./support/jmap-database.mjs";

// Email/query reads `text` and `body` through the messages_fts index (migration 0030) instead of LIKE, and pages in
// SQL. Every test that says "legacy" runs the LIKE statements the handler used before (kept here as the oracle).

const { processRequest } = jmap;

async function query(ctx, args) {
	const response = await processRequest(ctx, {
		using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
		methodCalls: [["Email/query", { accountId: "owner", ...args }, "c"]],
	});
	const [[name, result]] = response.methodResponses;
	// A method-level error (anchorNotFound) comes back as `error` with its type.
	assert.ok(name === "Email/query" || name === "error", JSON.stringify(result));
	return result;
}

let counter = 0;
function insert(database, row) {
	const id = row.id ?? `m-${String(++counter).padStart(5, "0")}`;
	const values = {
		id,
		user_id: "owner",
		mailbox_id: "mbx-000",
		direction: "inbound",
		from_addr: "Maya Ito <maya@acme.test>",
		to_addr: "mbx-000@example.com",
		cc_addr: null,
		bcc_addr: null,
		subject: "",
		snippet: null,
		text_body: null,
		html_body: null,
		status: "received",
		created_at: 1_000 + counter,
		thread_id: null,
		...row,
	};
	const names = Object.keys(values);
	database.db
		.prepare(`INSERT INTO messages (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`)
		.run(...names.map((name) => values[name]));
	return id;
}

/** The statements `Email/query` ran before: a substring LIKE per field, scoped like the handler (owner's mail). */
function legacy(database, kind, value) {
	const pattern = `%${value.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
	const columns =
		kind === "text"
			? ["subject", "from_addr", "to_addr", "cc_addr", "text_body", "snippet"]
			: ["text_body", "html_body"];
	const where = columns.map((column) => `${column} LIKE ? ESCAPE '\\'`).join(" OR ");
	return database.db
		.prepare(`SELECT id FROM messages WHERE status != 'screening' AND (${where}) ORDER BY created_at DESC, id DESC`)
		.all(...columns.map(() => pattern))
		.map((row) => row.id);
}

function corpus(database) {
	return {
		invoice: insert(database, { subject: "Invoice for March", text_body: "Please find the invoice attached." }),
		sender: insert(database, {
			subject: "Lunch?",
			from_addr: "Sam Okoro <sam@restaurant.example>",
			text_body: "Noon?",
		}),
		recipient: insert(database, { subject: "Plans", to_addr: "dana@harbor.example", text_body: "See you." }),
		cc: insert(database, { subject: "FYI", cc_addr: "legal@acme.test", text_body: "Looping legal in." }),
		html: insert(database, { subject: "Newsletter", html_body: "<p>Quarterly <b>results</b> are in</p>" }),
		phrase: insert(database, { subject: "Report", text_body: "The quarterly report is ready." }),
		split: insert(database, { subject: "Quarterly", text_body: "Our annual report follows." }),
		accents: insert(database, { subject: "Café Müller", text_body: "Réservation confirmée" }),
		symbols: insert(database, { subject: "Total", text_body: "Price: 100% (c) 2026 --- ok" }),
		plain: insert(database, { subject: "Nothing", text_body: "Nothing to see" }),
	};
}

for (const [kind, value] of [
	["text", "invoice"],
	["text", "maya"],
	["text", "restaurant"],
	["text", "harbor.example"],
	["text", "legal@acme.test"],
	["text", "march"],
	["text", "noon"],
	["body", "invoice"],
	["body", "attached"],
	["body", "results"],
	["body", "legal"],
]) {
	test(`${kind}: "${value}" finds what the LIKE statements found`, async (t) => {
		const { database, ctx } = await jmapContext(t);
		corpus(database);
		const expected = legacy(database, kind, value);
		assert.ok(expected.length > 0, "the corpus must hold a match");
		const result = await query(ctx, { filter: { [kind]: value }, calculateTotal: true });
		assert.deepEqual(result.ids, expected);
		assert.equal(result.total, expected.length);
	});
}

test("a word matches the start of a word, not a piece in the middle (the one thing the LIKE statements did more)", async (t) => {
	const { database, ctx } = await jmapContext(t);
	const ids = corpus(database);
	assert.ok(legacy(database, "text", "voice").includes(ids.invoice));
	assert.deepEqual((await query(ctx, { filter: { text: "voice" } })).ids, []);
	assert.deepEqual((await query(ctx, { filter: { text: "inv" } })).ids, [ids.invoice]);
	assert.deepEqual((await query(ctx, { filter: { body: "voice" } })).ids, []);
});

test("every word must occur, anywhere in the message; a quoted phrase must occur as written", async (t) => {
	const { database, ctx } = await jmapContext(t);
	const ids = corpus(database);
	// Both messages hold the words; only "phrase" holds them next to each other.
	assert.deepEqual(legacy(database, "text", "quarterly report"), [ids.phrase]);
	const words = (await query(ctx, { filter: { text: "quarterly report" } })).ids;
	assert.deepEqual(new Set(words), new Set([ids.phrase, ids.split]));
	assert.deepEqual((await query(ctx, { filter: { text: '"quarterly report"' } })).ids, [ids.phrase]);
	// A quoted phrase does not prefix-match its last word, a plain word does.
	assert.deepEqual((await query(ctx, { filter: { text: '"quarterly rep"' } })).ids, []);
});

test("matching ignores case and accents, as the index does", async (t) => {
	const { database, ctx } = await jmapContext(t);
	const ids = corpus(database);
	for (const value of ["CAFE muller", "café MÜLLER", "reservation"])
		assert.deepEqual((await query(ctx, { filter: { text: value } })).ids, [ids.accents], value);
});

test("text reads the HTML part too; body reads the text and HTML parts only", async (t) => {
	const { database, ctx } = await jmapContext(t);
	const ids = corpus(database);
	assert.deepEqual(legacy(database, "text", "results"), []);
	assert.deepEqual((await query(ctx, { filter: { text: "results" } })).ids, [ids.html]);
	assert.deepEqual((await query(ctx, { filter: { body: "results" } })).ids, [ids.html]);
	// Subject, sender and recipients are not body.
	assert.deepEqual((await query(ctx, { filter: { body: "dana" } })).ids, []);
	assert.deepEqual((await query(ctx, { filter: { body: "invoice" } })).ids, [ids.invoice]);
});

test("a value with no letter or digit to index is still a substring match", async (t) => {
	const { database, ctx } = await jmapContext(t);
	const ids = corpus(database);
	assert.deepEqual((await query(ctx, { filter: { text: "---" } })).ids, [ids.symbols]);
	assert.deepEqual((await query(ctx, { filter: { body: "---" } })).ids, [ids.symbols]);
	assert.deepEqual((await query(ctx, { filter: { body: "100%" } })).ids, legacy(database, "body", "100%"));
});

test("quotes and FTS syntax in a value are text, never query grammar", async (t) => {
	const { database, ctx } = await jmapContext(t);
	const ids = corpus(database);
	for (const value of [
		'"',
		'inv"oice',
		"invoice OR",
		"NOT invoice",
		"invoice*",
		"(invoice",
		"col:umn",
		"-invoice",
		"NEAR(a b)",
	])
		await query(ctx, { filter: { text: value } });
	// NOT is a word here ("not" starts "nothing"), and a leading dash is dropped, not a negation.
	assert.deepEqual((await query(ctx, { filter: { text: "NOT invoice" } })).ids, []);
	assert.deepEqual((await query(ctx, { filter: { text: "NOT nothing" } })).ids, [ids.plain]);
	assert.deepEqual((await query(ctx, { filter: { text: "-invoice" } })).ids, [ids.invoice]);
});

test("text and body combine with the rest of the filter, operators included", async (t) => {
	const { database, ctx } = await jmapContext(t, { mailboxCount: 2 });
	const ids = corpus(database);
	const other = insert(database, { mailbox_id: "mbx-001", subject: "Invoice elsewhere", text_body: "invoice" });
	const held = insert(database, { subject: "Invoice held", text_body: "invoice", status: "screening" });
	const mailbox = "mbx-001";
	assert.deepEqual(
		new Set((await query(ctx, { filter: { text: "invoice" } })).ids),
		new Set([ids.invoice, other]),
		"the held Screener message is never listed",
	);
	assert.ok(!(await query(ctx, { filter: { text: "invoice" } })).ids.includes(held));
	const { ids: inOne } = await query(ctx, {
		filter: { operator: "AND", conditions: [{ text: "invoice" }, { inMailbox: mailbox }] },
	});
	assert.deepEqual(inOne, [other]);
	const base = await query(ctx, {
		filter: { operator: "NOT", conditions: [{ text: "invoice" }] },
		calculateTotal: true,
	});
	assert.ok(!base.ids.includes(ids.invoice) && !base.ids.includes(other));
	const either = await query(ctx, {
		filter: { operator: "OR", conditions: [{ text: "invoice" }, { body: "results" }] },
	});
	assert.deepEqual(new Set(either.ids), new Set([ids.invoice, other, ids.html]));
});

test("the text filter runs on the full-text index and no longer scans the bodies", async (t) => {
	const { database, ctx } = await jmapContext(t);
	corpus(database);
	const statements = [];
	const prepare = database.prepare.bind(database);
	database.prepare = (sql) => (statements.push(sql), prepare(sql));
	await query(ctx, { filter: { text: "invoice", body: "attached" }, calculateTotal: true });
	const selects = statements.filter((sql) => /from "messages" where/i.test(sql));
	assert.ok(selects.length >= 2);
	for (const sql of selects) {
		assert.match(sql, /messages_fts MATCH/);
		assert.doesNotMatch(sql, / like /i);
	}
});

/** Many messages with equal timestamps, in several threads, for the paging tests. */
function bulk(database, count) {
	database.db
		.prepare(
			`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
			 INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, created_at, thread_id)
			 SELECT printf('b-%06d', i), 'owner', 'mbx-000', 'inbound', 'bulk@example.net', 'mbx-000@example.com',
				'Bulk ' || i, CASE WHEN i % 7 = 0 THEN 'seven report' ELSE 'filler' END, 'received', 5000 + (i / 5),
				CASE WHEN i % 3 = 0 THEN printf('t-%05d', i / 9) END
			 FROM n`,
		)
		.run(count);
}

/** The old handler's algorithm over the whole ordered list: collapse, anchor, negative position, slice. */
function legacyPage(rows, { collapse, position = 0, anchor, anchorOffset = 0, limit = 250 }) {
	let ordered = rows.map((row) => row.id);
	if (collapse) {
		const seen = new Set();
		ordered = rows.filter((row) => (seen.has(row.thread) ? false : (seen.add(row.thread), true))).map((row) => row.id);
	}
	if (anchor) {
		const index = ordered.indexOf(anchor);
		if (index < 0) return null;
		position = Math.max(index + anchorOffset, 0);
	}
	if (position < 0) position = Math.max(ordered.length + position, 0);
	return { position, ids: ordered.slice(position, position + limit), total: ordered.length };
}

function allRows(database, where = "1") {
	return database.db
		.prepare(
			`SELECT id, coalesce(thread_id, id) AS thread FROM messages WHERE status != 'screening' AND ${where} ORDER BY created_at DESC, id DESC`,
		)
		.all();
}

test("paging walks the whole result in a fixed order, equal timestamps included", async (t) => {
	const { database, ctx } = await jmapContext(t);
	bulk(database, 1_200);
	const rows = allRows(database);
	const seen = [];
	for (let position = 0; position < rows.length; position += 250) {
		const page = await query(ctx, { position, limit: 250 });
		assert.equal(page.position, position);
		seen.push(...page.ids);
	}
	assert.deepEqual(
		seen,
		rows.map((row) => row.id),
	);
	assert.equal(new Set(seen).size, rows.length);
});

test("results past the first 10,000 are reachable and the total counts them all", async (t) => {
	const { database, ctx } = await jmapContext(t);
	bulk(database, 10_400);
	const rows = allRows(database);
	const page = await query(ctx, { position: 10_300, limit: 250, calculateTotal: true });
	assert.equal(page.total, 10_400);
	assert.deepEqual(
		page.ids,
		rows.slice(10_300).map((row) => row.id),
	);
	const last = await query(ctx, { position: -5, limit: 10 });
	assert.equal(last.position, 10_395);
	assert.deepEqual(
		last.ids,
		rows.slice(-5).map((row) => row.id),
	);
	const anchored = await query(ctx, { anchor: rows[10_350].id, anchorOffset: -2, limit: 3 });
	assert.equal(anchored.position, 10_348);
	assert.deepEqual(
		anchored.ids,
		rows.slice(10_348, 10_351).map((row) => row.id),
	);
});

for (const collapse of [false, true]) {
	test(`position, anchor, limit and total agree with the old algorithm (collapseThreads ${collapse})`, async (t) => {
		const { database, ctx } = await jmapContext(t);
		bulk(database, 900);
		const rows = allRows(database);
		const cases = [
			{},
			{ position: 40, limit: 17 },
			{ position: -30, limit: 100 },
			{ position: -5000, limit: 4 },
			{ position: 5000, limit: 10 },
			{ limit: 0 },
			{ anchor: rows[100].id, limit: 20 },
			{ anchor: rows[100].id, anchorOffset: 5, limit: 20 },
			{ anchor: rows[3].id, anchorOffset: -50, limit: 20 },
			{ anchor: rows[800].id, anchorOffset: -1, limit: 250 },
		];
		for (const args of cases) {
			const expected = legacyPage(rows, { collapse, ...args });
			const actual = await query(ctx, { collapseThreads: collapse, calculateTotal: true, ...args });
			if (!expected) {
				assert.equal(actual.type, "anchorNotFound");
				continue;
			}
			assert.deepEqual(
				{ position: actual.position, ids: actual.ids, total: actual.total },
				{ position: expected.position, ids: expected.ids, total: expected.total },
				JSON.stringify(args),
			);
		}
	});
}

test("an anchor hidden by collapseThreads or by the filter is anchorNotFound", async (t) => {
	const { database, ctx } = await jmapContext(t);
	bulk(database, 100);
	const collapsed = await query(ctx, { collapseThreads: true, limit: 250 });
	const hiddenId = database.db
		.prepare(`SELECT id FROM messages WHERE id NOT IN (${collapsed.ids.map(() => "?").join(",")}) LIMIT 1`)
		.get(...collapsed.ids).id;
	assert.equal((await query(ctx, { collapseThreads: true, anchor: hiddenId })).type, "anchorNotFound");
	assert.equal((await query(ctx, { anchor: hiddenId })).type, undefined);
	assert.equal((await query(ctx, { filter: { text: "nothingmatches" }, anchor: "b-000001" })).type, "anchorNotFound");
});

test("a collapsed, filtered, anchored query stays under D1's bound-parameter cap", async (t) => {
	const { database, ctx } = await jmapContext(t, { mailboxCount: 3 });
	bulk(database, 200);
	const stats = limitBoundParameters(database);
	const filter = {
		operator: "AND",
		conditions: [{ text: "seven report" }, { body: "seven" }, { inMailbox: "mbx-000" }, { hasKeyword: "$seen" }],
	};
	await query(ctx, { filter, collapseThreads: true, calculateTotal: true, anchor: "b-000007", anchorOffset: -1 });
	assert.ok(stats.maxBound > 0 && stats.maxBound < 60, `bound ${stats.maxBound}`);
});

test("text search pages the same way as the unfiltered list", async (t) => {
	const { database, ctx } = await jmapContext(t);
	bulk(database, 1_500);
	const rows = allRows(database, "text_body LIKE '%seven report%'");
	assert.equal(rows.length, 214);
	const seen = [];
	let total;
	for (let position = 0; position < rows.length; position += 100) {
		const page = await query(ctx, { filter: { body: "seven report" }, position, limit: 100, calculateTotal: true });
		total = page.total;
		seen.push(...page.ids);
	}
	assert.equal(total, 214);
	assert.deepEqual(
		seen,
		rows.map((row) => row.id),
	);
	const asc = await query(ctx, {
		filter: { text: "seven" },
		sort: [{ property: "receivedAt", isAscending: true }],
		limit: 5,
	});
	assert.deepEqual(
		asc.ids,
		[...rows]
			.reverse()
			.slice(0, 5)
			.map((row) => row.id),
	);
});

test("a comparator without isAscending sorts ascending, and ties keep one order either way", async (t) => {
	const { database, ctx } = await jmapContext(t);
	bulk(database, 60);
	const rows = allRows(database).map((row) => row.id);
	assert.deepEqual(
		(await query(ctx, { sort: [{ property: "receivedAt" }], limit: 12 })).ids,
		[...rows].reverse().slice(0, 12),
	);
	assert.deepEqual(
		(await query(ctx, { sort: [{ property: "receivedAt", isAscending: false }], limit: 12 })).ids,
		rows.slice(0, 12),
	);
	assert.deepEqual((await query(ctx, { limit: 12 })).ids, rows.slice(0, 12));
	const bySubject = await query(ctx, { sort: [{ property: "from", isAscending: true }], limit: 250 });
	assert.equal(new Set(bySubject.ids).size, 60);
});

test("limit is capped at the server's maximum", async (t) => {
	const { database, ctx } = await jmapContext(t);
	bulk(database, 300);
	assert.equal((await query(ctx, { limit: 9_999 })).ids.length, 250);
	assert.equal((await query(ctx, { limit: 0 })).ids.length, 0);
	assert.equal((await query(ctx, { limit: null, position: null, anchorOffset: null })).ids.length, 250);
});

test("a position, anchorOffset or limit that is not an integer in range is invalidArguments, never a database error", async (t) => {
	const { database, ctx } = await jmapContext(t);
	bulk(database, 20);
	const anchor = "b-000005";
	for (const args of [
		{ anchor, anchorOffset: 1.5 },
		{ position: 1.5 },
		{ position: 1e20 },
		{ position: -1e20 },
		{ anchor, anchorOffset: 1e20 },
		{ position: "3" },
		{ position: Number.NaN },
		{ limit: -1 },
		{ limit: 2.5 },
		{ limit: "x" },
		{ limit: 1e20 },
	]) {
		const result = await query(ctx, args);
		assert.equal(result.type, "invalidArguments", JSON.stringify(args));
	}
	// The largest integers JMAP allows are valid: the page is empty (or the whole result), not an error.
	const max = Number.MAX_SAFE_INTEGER;
	assert.deepEqual((await query(ctx, { position: max })).ids, []);
	assert.equal((await query(ctx, { position: -max })).position, 0);
	assert.deepEqual((await query(ctx, { anchor, anchorOffset: max })).ids, []);
	assert.equal((await query(ctx, { anchor, anchorOffset: -max, limit: 1 })).position, 0);
});

test("collapseThreads binds the filter once: a filter at the cap of the plain query stays under D1's 100 parameters", async (t) => {
	// A key's own mailboxes excluded one by one, as a client does for "everything but the sent mailboxes".
	const { database, ctx, mailboxIds } = await jmapContext(t, { mailboxCount: 15 });
	bulk(database, 200);
	const filter = {
		operator: "AND",
		conditions: [{ text: "seven report" }, { inMailboxOtherThan: mailboxIds.slice(1, 14).map((id) => `${id}~sent`) }],
	};
	const plain = limitBoundParameters(database);
	await query(ctx, { filter, calculateTotal: true });
	const plainBound = plain.maxBound;
	assert.ok(plainBound > 50, `the plain query binds ${plainBound}`);

	for (const args of [
		{ collapseThreads: true },
		{ collapseThreads: true, calculateTotal: true },
		{ collapseThreads: true, anchor: "b-000007", anchorOffset: -1 },
		{ collapseThreads: true, position: -3, limit: 5 },
	]) {
		const stats = limitBoundParameters(database);
		const result = await query(ctx, { filter, ...args });
		assert.equal(result.type, undefined, JSON.stringify(result));
		assert.ok(stats.maxBound <= plainBound + 2, `${JSON.stringify(args)} binds ${stats.maxBound}, plain ${plainBound}`);
		assert.ok(stats.maxBound < 100);
	}
});

test("unspaced scripts are matched as substrings, since the index holds a whole run as one word", async (t) => {
	const { database, ctx } = await jmapContext(t);
	const japanese = insert(database, { subject: "お知らせ", text_body: "東京都の会議について" });
	const thai = insert(database, { subject: "ประชุม", text_body: "การประชุมใหญ่ประจำปี" });
	const mixed = insert(database, { subject: "Agenda", text_body: "Meeting about 会議 and budget" });
	const other = insert(database, { subject: "Other", text_body: "nothing here" });
	assert.deepEqual(legacy(database, "text", "会議").sort(), [japanese, mixed].sort());
	assert.deepEqual((await query(ctx, { filter: { text: "会議" } })).ids.sort(), [japanese, mixed].sort());
	assert.deepEqual((await query(ctx, { filter: { body: "会議" } })).ids.sort(), [japanese, mixed].sort());
	assert.deepEqual((await query(ctx, { filter: { text: "ประชุม" } })).ids.sort(), [thai].sort());
	// Every word still has to occur: the substring term and the indexed word are ANDed.
	assert.deepEqual((await query(ctx, { filter: { text: "会議 budget" } })).ids, [mixed]);
	assert.deepEqual((await query(ctx, { filter: { text: "会議 absent" } })).ids, []);
	assert.deepEqual((await query(ctx, { filter: { text: '"東京都の会議"' } })).ids, [japanese]);
	assert.ok(!(await query(ctx, { filter: { text: "会議" } })).ids.includes(other));
});

test("a one-letter word is a whole word, not the start of every word", async (t) => {
	const { database, ctx } = await jmapContext(t);
	const whole = insert(database, { subject: "Plan A", text_body: "Option a is cheaper" });
	const longer = insert(database, { subject: "Apples", text_body: "Another attachment about avocado" });
	assert.deepEqual((await query(ctx, { filter: { text: "a" } })).ids, [whole]);
	assert.deepEqual((await query(ctx, { filter: { body: "a" } })).ids, [whole]);
	// Two letters and more still match the start of a word, and a one-letter word combines with them.
	assert.deepEqual(new Set((await query(ctx, { filter: { text: "an" } })).ids), new Set([longer]));
	assert.deepEqual((await query(ctx, { filter: { text: "a cheap" } })).ids, [whole]);
});
