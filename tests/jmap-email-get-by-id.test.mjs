import assert from "node:assert/strict";
import test from "node:test";
import { jmap, jmapContext } from "./support/jmap-database.mjs";

// Email/get reads by primary key and applies the JMAP scope to the rows that come back (upstream Mailflare #553):
// with the scope in the WHERE clause SQLite may pick a mailbox_id index and read the whole mailbox for a few ids.

const { processRequest } = jmap;

/** Rows across two mailboxes, with a held Screener message and drafts by the key's user and by someone else. */
function seed(database) {
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, created_at) VALUES ('other', 'other@example.com', 'hash', 'Other', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, created_at) VALUES
			('in-0', 'owner', 'mbx-000', 'inbound', 'a@example.net', 'mbx-000@example.com', 'received', 1),
			('sent-0', 'owner', 'mbx-000', 'outbound', 'mbx-000@example.com', 'a@example.net', 'sent', 2),
			('held-0', 'owner', 'mbx-000', 'inbound', 'b@example.net', 'mbx-000@example.com', 'screening', 3),
			('draft-own', 'owner', 'mbx-000', 'outbound', 'mbx-000@example.com', 'a@example.net', 'draft', 4),
			('draft-other', 'other', 'mbx-000', 'outbound', 'mbx-000@example.com', 'a@example.net', 'draft', 5),
			('in-1', 'owner', 'mbx-001', 'inbound', 'a@example.net', 'mbx-001@example.com', 'received', 6);
	`);
	return ["in-0", "sent-0", "held-0", "draft-own", "draft-other", "in-1", "gone"];
}

async function call(ctx, method, args) {
	const response = await processRequest(ctx, {
		using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
		methodCalls: [[method, { accountId: "owner", ...args }, "c"]],
	});
	const [[name, result]] = response.methodResponses;
	assert.equal(name, method, JSON.stringify(result));
	return result;
}

for (const [label, mailboxIds, expected] of [
	["a key for every mailbox", null, ["draft-own", "in-0", "in-1", "sent-0"]],
	["a key for one mailbox", ["mbx-000"], ["draft-own", "in-0", "sent-0"]],
	["a key for a mailbox the user no longer reads", ["mbx-gone"], []],
]) {
	test(`Email/get returns what Email/query lists, for ${label}`, async (t) => {
		const { database, ctx } = await jmapContext(t, { mailboxCount: 2 });
		const requested = seed(database);
		ctx.auth.mailboxIds = mailboxIds;

		const queried = await call(ctx, "Email/query", {});
		const got = await call(ctx, "Email/get", { ids: requested, properties: ["id"] });
		const listed = got.list.map((email) => email.id).sort();
		assert.deepEqual(listed, expected);
		assert.deepEqual(listed, [...queried.ids].sort());
		assert.deepEqual(got.notFound.sort(), requested.filter((id) => !expected.includes(id)).sort());
	});
}

test("Email/get selects its messages by id alone", async (t) => {
	const { database, ctx } = await jmapContext(t, { mailboxCount: 2 });
	const requested = seed(database);
	const statements = [];
	const prepare = database.prepare.bind(database);
	database.prepare = (sql) => (statements.push(sql), prepare(sql));

	await call(ctx, "Email/get", { ids: requested, properties: ["id"] });
	const lookups = statements.filter((sql) => /from "messages" where "messages"\."id" in/i.test(sql));
	// The rows by id, then the bodies of the rows in scope only (four of the seven ids).
	assert.equal(lookups.length, 2, lookups.join("\n"));
	for (const sql of lookups) assert.doesNotMatch(sql.split(/ where /i)[1], /mailbox_id|status|user_id/);
	assert.equal(lookups[1].match(/\?/g).length, 4);
});
