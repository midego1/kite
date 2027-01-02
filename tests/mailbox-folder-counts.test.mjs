import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

// Inbox PR 8: the per-folder breakdown in each `mailboxes[]` entry of /api/messages/counts, and the client helpers
// the glass rail (per-mailbox Inbox unread) and the lane heads read it with.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = makeBundleDirectory("kite-mailbox-folder-counts-test-");
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export { GET as countMessages } from "./src/app/api/messages/counts/route.ts";
			export { buildMessageCounts, parseCountsBreakdown } from "./src/app/api/messages/counts/utils.ts";
			export * from "./src/lib/mailboxes/mailbox-counts-utils.ts";
			export { getInboxUnreadChange, reverseCountsDelta } from "./src/lib/messages/thread-unread-utils.ts";
		`,
		resolveDir: root,
		sourcefile: "mailbox-folder-counts-test-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	sourcemap: "inline",
	absWorkingDir: root,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: {
		"next/headers": "next/headers.js",
		"next/server": "next/server.js",
		"cloudflare:workers": "./server/runtime/cloudflare-workers.ts",
	},
	logLevel: "silent",
});
const m = await import(pathToFileURL(join(directory, "entry.mjs")).href);

const FOLDERS = ["inbox", "starred", "snoozed", "sent", "drafts", "archived", "trash", "spam", "screener"];

/** Every mailbox's breakdown added up, folder by folder. */
function summed(mailboxes) {
	return Object.fromEntries(
		FOLDERS.map((folder) => [
			folder,
			m.sumMailboxFolderCount(
				mailboxes,
				mailboxes.map((count) => count.mailboxId),
				folder,
			),
		]),
	);
}

test("each mailbox gets its own folders, and they add up to the top-level ones", () => {
	const later = new Date(Date.now() + 86_400_000);
	const row = (mailboxId, fields, total = 1) => ({
		mailboxId,
		folderId: null,
		direction: "inbound",
		status: "received",
		read: false,
		starred: false,
		snoozedUntil: null,
		total,
		...fields,
	});
	const counts = m.buildMessageCounts(
		[
			row("a", {}, 3),
			row("a", { read: true }, 2),
			row("a", { starred: true }, 1),
			row("a", { direction: "outbound", status: "sent", read: true }, 4),
			row("a", { direction: "outbound", status: "draft", read: true }, 2),
			row("b", {}, 5),
			row("b", { status: "spam" }, 2),
			row("b", { status: "trash", read: true }, 1),
			row("b", { status: "archived" }, 1),
			row("b", { snoozedUntil: later }, 1),
			row("b", { folderId: "f" }, 6),
			row("c", { status: "screening" }, 2),
		],
		new Set(FOLDERS),
	);
	const [a, b, c] = ["a", "b", "c"].map((id) => counts.mailboxes.find((count) => count.mailboxId === id));
	assert.deepEqual(a.folders, {
		inbox: { total: 6, unread: 4 },
		starred: { total: 1, unread: 1 },
		sent: { total: 4, unread: 0 },
		drafts: { total: 2, unread: 0 },
	});
	assert.deepEqual(b.folders, {
		inbox: { total: 5, unread: 5 },
		spam: { total: 2, unread: 2 },
		trash: { total: 1, unread: 0 },
		archived: { total: 1, unread: 1 },
		snoozed: { total: 1, unread: 1 },
	});
	assert.equal(b.folders.inbox.total, b.inbox, "the Inbox total is the one the entry already had");
	assert.deepEqual(
		counts.customFolders.f,
		{ total: 6, unread: 6 },
		"a user folder is not an Inbox, per mailbox either",
	);
	// Held mail counts toward the mailbox's Screener only, never its totals, as at the top level.
	assert.deepEqual(c, {
		mailboxId: "c",
		total: 0,
		unread: 0,
		inbox: 0,
		folders: { screener: { total: 2, unread: 2 } },
	});
	assert.deepEqual(summed(counts.mailboxes), counts.folders);
	assert.equal(
		JSON.stringify(a.folders).includes("trash"),
		false,
		"sparse: a folder the mailbox has no mail in is left out of the answer",
	);
	for (const count of counts.mailboxes)
		for (const value of Object.values(count.folders)) assert.ok(value.total > 0, "no folder with a total of 0");
});

test("the breakdown is opt-in, per folder", () => {
	const rows = [
		{
			mailboxId: "a",
			folderId: null,
			direction: "inbound",
			status: "received",
			read: false,
			starred: false,
			snoozedUntil: null,
			total: 2,
		},
		{
			mailboxId: "a",
			folderId: null,
			direction: "outbound",
			status: "sent",
			read: true,
			starred: false,
			snoozedUntil: null,
			total: 3,
		},
		{
			mailboxId: "c",
			folderId: null,
			direction: "inbound",
			status: "screening",
			read: false,
			starred: false,
			snoozedUntil: null,
			total: 1,
		},
	];
	const plain = m.buildMessageCounts(rows);
	assert.equal(
		plain.mailboxes.some((count) => "folders" in count),
		false,
		"nothing asked for, no breakdown at all",
	);
	const inbox = m.buildMessageCounts(rows, m.parseCountsBreakdown("inbox"));
	assert.deepEqual(inbox.mailboxes.find((count) => count.mailboxId === "a").folders, {
		inbox: { total: 2, unread: 2 },
	});
	// A mailbox with only held mail: no Inbox entry, so its Inbox reads as nothing unread.
	const held = inbox.mailboxes.find((count) => count.mailboxId === "c");
	assert.deepEqual(held, { mailboxId: "c", total: 0, unread: 0, inbox: 0, folders: {} });
	assert.deepEqual(m.mailboxFolderCount(inbox.mailboxes, "c", "inbox"), { total: 0, unread: 0 });
	assert.deepEqual([...m.parseCountsBreakdown("sent, inbox,nope,,drafts")].sort(), ["drafts", "inbox", "sent"]);
	assert.equal(m.parseCountsBreakdown(null).size, 0);
});

test("the helpers read a mailbox's folder, several mailboxes added up, and nothing for one left out", () => {
	const mailboxes = [
		{
			mailboxId: "a",
			total: 9,
			unread: 4,
			inbox: 6,
			folders: { inbox: { total: 6, unread: 4 }, sent: { total: 3, unread: 0 } },
		},
		{ mailboxId: "b", total: 5, unread: 5, inbox: 5, folders: { inbox: { total: 5, unread: 5 } } },
		// An answer from before the breakdown: no folders at all.
		{ mailboxId: "old", total: 2, unread: 2, inbox: 2 },
	];
	assert.deepEqual(m.mailboxFolderCount(mailboxes, "a", "inbox"), { total: 6, unread: 4 });
	assert.deepEqual(m.mailboxFolderCount(mailboxes, "b", "drafts"), { total: 0, unread: 0 });
	assert.deepEqual(m.mailboxFolderCount(mailboxes, "gone", "inbox"), { total: 0, unread: 0 });
	assert.deepEqual(m.mailboxFolderCount(mailboxes, "old", "inbox"), { total: 0, unread: 0 });
	assert.deepEqual(m.sumMailboxFolderCount(mailboxes, ["a", "b"], "inbox"), { total: 11, unread: 9 });
	assert.deepEqual(m.sumMailboxFolderCount(mailboxes, ["b", "old"], "inbox"), { total: 5, unread: 5 });
	assert.deepEqual(m.sumMailboxFolderCount(mailboxes, [], "inbox"), { total: 0, unread: 0 });
});

test("a read or unread change in the Inbox moves each mailbox's Inbox unread with the total, and undoes exactly", () => {
	const rows = [
		{ id: "1", direction: "inbound", read: false, mailboxId: "a" },
		{ id: "2", direction: "inbound", read: false, mailboxId: "b" },
		{ id: "3", direction: "inbound", read: true, mailboxId: "b" },
		{ id: "4", direction: "outbound", read: true, mailboxId: "a" },
		// A conversation row: three inbound messages, two of them unread.
		{
			id: "5",
			direction: "inbound",
			read: false,
			mailboxId: "b",
			threadMessageIds: ["5", "6", "7"],
			threadUnread: 2,
			threadInboundCount: 3,
		},
	];
	const read = m.getInboxUnreadChange(rows, true, true);
	assert.deepEqual(read, { inboxUnreadDelta: -4, mailboxInboxUnreadDeltas: { a: -1, b: -3 } });
	assert.deepEqual(m.getInboxUnreadChange(rows, false, true), {
		inboxUnreadDelta: 2,
		mailboxInboxUnreadDeltas: { b: 2 },
	});
	assert.equal(m.getInboxUnreadChange(rows, null, true), null);
	assert.equal(m.getInboxUnreadChange(rows, true, false), null, "only the Inbox list moves the Inbox count");
	assert.equal(m.getInboxUnreadChange([rows[2]], true, true), null);

	const counts = {
		folders: { inbox: { total: 20, unread: 9 } },
		customFolders: {},
		mailboxes: [
			{ mailboxId: "a", total: 10, unread: 4, inbox: 8, folders: { inbox: { total: 8, unread: 3 } } },
			{ mailboxId: "b", total: 12, unread: 6, inbox: 12, folders: { inbox: { total: 12, unread: 2 } } },
			{ mailboxId: "c", total: 1, unread: 1, inbox: 1, folders: { inbox: { total: 1, unread: 1 } } },
		],
	};
	const after = m.applyMessageCountsDelta(counts, read);
	assert.equal(after.folders.inbox.unread, 5);
	assert.deepEqual(
		after.mailboxes.map((count) => [count.mailboxId, count.unread, count.folders.inbox.unread]),
		[
			["a", 3, 2],
			["b", 3, 0],
			["c", 1, 1],
		],
		"never below zero, and a mailbox the change did not touch keeps its object",
	);
	assert.equal(after.mailboxes[2], counts.mailboxes[2]);
	assert.equal(m.applyMessageCountsDelta(counts, {}), counts);
	const undone = m.applyMessageCountsDelta(
		m.applyMessageCountsDelta(counts, { inboxUnreadDelta: -1, mailboxInboxUnreadDeltas: { a: -1 } }),
		m.reverseCountsDelta({ inboxUnreadDelta: -1, mailboxInboxUnreadDeltas: { a: -1 } }),
	);
	assert.deepEqual(undone, counts);
	assert.deepEqual(m.applyMessageCountsDelta(counts, { inboxUnreadDelta: -2 }).mailboxes, counts.mailboxes);
});

test("a read moves a mailbox's unread when the answer carries no breakdown", () => {
	// The breakdown is opt-in, so the classic switcher's answer has no `folders`: its per-mailbox unread must still move.
	const counts = {
		folders: { inbox: { total: 4, unread: 3 } },
		mailboxes: [
			{ mailboxId: "a", total: 3, unread: 2 },
			{ mailboxId: "b", total: 1, unread: 1 },
		],
	};
	const after = m.applyMessageCountsDelta(counts, { inboxUnreadDelta: -1, mailboxInboxUnreadDeltas: { a: -1 } });
	assert.equal(after.folders.inbox.unread, 2);
	assert.deepEqual(after.mailboxes[0], { mailboxId: "a", total: 3, unread: 1 });
	assert.equal("folders" in after.mailboxes[0], false, "no breakdown is invented");
	assert.equal(after.mailboxes[1], counts.mailboxes[1]);
});

/** Every statement a request runs, with its bound values, for EXPLAIN QUERY PLAN. */
function recordStatements(database) {
	const statements = [];
	const prepare = database.prepare.bind(database);
	database.prepare = (sql) => {
		const statement = prepare(sql);
		const bind = statement.bind.bind(statement);
		statement.bind = (...values) => {
			statements.push({ sql, values });
			return bind(...values);
		};
		return statement;
	};
	return statements;
}

async function fixture(t) {
	const database = new m.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await m.applyMigrations(database, join(root, "drizzle/migrations"));
	// The owner has their own mailbox and full access to the team's shared one; the other user's mailbox is theirs alone.
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES
			('owner', 'owner@example.test', 'hash', 'Owner', 'admin', 1),
			('team', 'team@example.test', 'hash', 'Team', 'user', 1),
			('other', 'other@example.test', 'hash', 'Other', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('domain', 'owner', 'example.test', 'zone', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES
			('home', 'owner', 'domain', 'owner', 'personal', 1),
			('support', 'team', 'domain', 'support', 'shared', 1),
			('private', 'other', 'domain', 'other', 'personal', 1);
		INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES ('grant', 'support', 'owner', 'full_access', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, created_at) VALUES
			('home-1', 'owner', 'home', 'inbound', 'sam@partner.test', 'owner@example.test', 'One', 'received', 0, 1),
			('home-2', 'owner', 'home', 'inbound', 'sam@partner.test', 'owner@example.test', 'Two', 'received', 1, 2),
			('home-sent', 'owner', 'home', 'outbound', 'owner@example.test', 'sam@partner.test', 'Re', 'sent', 1, 3),
			('home-draft', 'owner', 'home', 'outbound', 'owner@example.test', 'sam@partner.test', 'Draft', 'draft', 1, 4),
			('support-1', 'team', 'support', 'inbound', 'lee@partner.test', 'support@example.test', 'Help', 'received', 0, 5),
			('support-2', 'team', 'support', 'inbound', 'lee@partner.test', 'support@example.test', 'More', 'received', 0, 6),
			('support-draft-mine', 'owner', 'support', 'outbound', 'support@example.test', 'lee@partner.test', 'Mine', 'draft', 1, 7),
			('support-draft-team', 'team', 'support', 'outbound', 'support@example.test', 'lee@partner.test', 'Theirs', 'draft', 1, 8),
			('support-draft-team-2', 'team', 'support', 'outbound', 'support@example.test', 'lee@partner.test', 'Theirs', 'draft', 1, 9),
			('private-1', 'other', 'private', 'inbound', 'zed@partner.test', 'other@example.test', 'Secret', 'received', 0, 10),
			('private-draft', 'other', 'private', 'outbound', 'other@example.test', 'zed@partner.test', 'Secret', 'draft', 1, 11);
	`);
	const env = { DB: database, KITE_RUNTIME: "node" };
	globalThis.__kiteNodeEnv = env;
	t.after(() => {
		delete globalThis.__kiteNodeEnv;
	});
	const session = await m.createSession(env, "owner");
	const get = async (path) => {
		const response = await m.countMessages(
			new Request(`https://kite.test${path}`, { headers: { Authorization: `Bearer ${session}` } }),
		);
		return { status: response.status, body: await response.json() };
	};
	return { get, database };
}

const byId = (counts) => Object.fromEntries(counts.mailboxes.map((count) => [count.mailboxId, count]));

test("the endpoint's breakdown counts only the user's own drafts, per mailbox too", async (t) => {
	const { get } = await fixture(t);
	const { status, body } = await get(`/api/messages/counts?breakdown=${FOLDERS.join(",")}`);
	assert.equal(status, 200);
	const mailboxes = byId(body.counts);
	assert.deepEqual(mailboxes.home.folders, {
		inbox: { total: 2, unread: 1 },
		sent: { total: 1, unread: 0 },
		drafts: { total: 1, unread: 0 },
	});
	assert.deepEqual(
		mailboxes.support.folders,
		{
			inbox: { total: 2, unread: 2 },
			drafts: { total: 1, unread: 0 },
		},
		"the team's two drafts in the shared mailbox are theirs, not counted for the owner",
	);
	assert.equal(mailboxes.support.total, 3);
	assert.deepEqual(body.counts.folders.drafts, { total: 2, unread: 0 });
	assert.deepEqual(summed(body.counts.mailboxes), body.counts.folders);
});

test("a mailbox the user cannot open is never counted, and asking for it is not found", async (t) => {
	const { get } = await fixture(t);
	const all = await get("/api/messages/counts");
	assert.deepEqual(Object.keys(byId(all.body.counts)).sort(), ["home", "support"], "an admin is no exception");
	assert.equal(JSON.stringify(all.body).includes("private"), false);
	assert.equal((await get("/api/messages/counts?mailboxId=private")).status, 404);
	assert.equal((await get("/api/messages/counts?mailboxIds=home,private")).status, 404);
	const one = await get("/api/messages/counts?mailboxId=support");
	assert.deepEqual(Object.keys(byId(one.body.counts)), ["support"]);
	assert.deepEqual(one.body.counts.folders.inbox, { total: 2, unread: 2 });
});

test("the breakdown adds no query: the mail is still grouped straight off messages_counts_idx", async (t) => {
	const { get, database } = await fixture(t);
	const statements = recordStatements(database);
	for (const path of [
		"/api/messages/counts?breakdown=inbox",
		"/api/messages/counts?mailboxIds=home,support&breakdown=inbox,sent",
	]) {
		statements.length = 0;
		assert.equal((await get(path)).status, 200);
		const counted = statements.filter(({ sql }) => /from "messages"/i.test(sql) && /group by/i.test(sql));
		assert.equal(counted.length, 2, "one grouped query for the mail, one for the user's own drafts");
		const plans = counted.map(({ sql, values }) =>
			database.db
				.prepare(`EXPLAIN QUERY PLAN ${sql}`)
				.all(...values)
				.map((step) => step.detail),
		);
		for (const plan of plans)
			assert.ok(!plan.some((detail) => /^SCAN messages\b/.test(detail)), `no table scan: ${plan.join(" | ")}`);
		// The mail itself, every row but the drafts: a covering index walk per mailbox, grouped in index order.
		const mail = plans[counted.findIndex(({ sql }) => !/"user_id" = \?/.test(sql))];
		const steps = mail.join(" | ");
		assert.ok(
			mail.some((detail) => /COVERING INDEX messages_counts_idx\b/.test(detail)),
			steps,
		);
		assert.ok(!/TEMP B-TREE FOR GROUP BY/.test(steps), `grouped off the index, no sort: ${steps}`);
	}
});

test("a scope takes only its own mailboxes' part of a change", () => {
	const delta = {
		inboxUnreadDelta: -3,
		mailboxInboxUnreadDeltas: { a: -1, b: -2 },
		elsewhere: { mailboxId: "b", folders: ["starred"], inInbox: true, unreadDelta: -1 },
	};
	assert.equal(m.countsDeltaInScope(delta, null), delta);
	assert.deepEqual(m.countsDeltaInScope(delta, "a"), {
		inboxUnreadDelta: -1,
		mailboxInboxUnreadDeltas: { a: -1 },
		elsewhere: undefined,
	});
	assert.deepEqual(m.countsDeltaInScope(delta, "a,b"), delta);
	assert.equal(m.countsDeltaInScope(delta, "c").inboxUnreadDelta, 0);
	// Without the numbers per mailbox the change counts whole.
	assert.equal(m.countsDeltaInScope({ inboxUnreadDelta: -1 }, "a").inboxUnreadDelta, -1);
});

test("a read email leaves Starred, its own folder and its mailbox's unread too, and nothing else", () => {
	const count = (unread) => ({ total: 9, unread });
	const counts = {
		folders: { inbox: count(4), starred: count(2) },
		customFolders: { f1: count(3), f2: count(5) },
		mailboxes: [
			{ mailboxId: "a", total: 9, unread: 6, folders: { starred: count(2) } },
			{ mailboxId: "b", total: 9, unread: 7 },
		],
	};
	const elsewhere = {
		mailboxId: "a",
		folders: ["starred", "snoozed"],
		folderId: "f1",
		inInbox: false,
		unreadDelta: -1,
	};
	const next = m.applyMessageCountsDelta(counts, { elsewhere });
	assert.deepEqual(next.folders, { inbox: count(4), starred: count(1) }, "a folder the answer left out stays out");
	assert.deepEqual(next.customFolders, { f1: count(2), f2: count(5) });
	assert.deepEqual(next.mailboxes[0], { mailboxId: "a", total: 9, unread: 5, folders: { starred: count(1) } });
	assert.equal(next.mailboxes[1], counts.mailboxes[1]);
	// The Inbox part already moved the mailbox's unread, so an email in the Inbox does not count there twice.
	const both = m.applyMessageCountsDelta(counts, {
		inboxUnreadDelta: -1,
		mailboxInboxUnreadDeltas: { a: -1 },
		elsewhere: { ...elsewhere, folderId: undefined, inInbox: true },
	});
	assert.equal(both.folders.inbox.unread, 3);
	assert.equal(both.mailboxes[0].unread, 5);
	assert.equal(both.customFolders, counts.customFolders);
});
