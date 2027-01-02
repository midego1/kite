import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { copyMigrationsBefore, migrationsDir } from "./support/module-database.mjs";
import { root } from "./support/modules-bundle.mjs";
import { countWaves } from "./support/d1-waves.mjs";

// The message list, the conversation view, the summary state, the avatar route and the mailbox list read what they
// need side by side (or in one query) instead of one read after another. These tests pin that the answers did not
// change: the same addresses in the same order, the same switches while a migration is pending, the same
// conversation for the same people, and the same refusal when several reads could refuse.

const bundleDirectory = makeBundleDirectory("kite-parallel-loaders-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { createDb } from "./src/db/index.ts";
			export { getMailboxDomainAddresses, getMailboxesDomainAddresses } from "./src/lib/mailboxes/domain-addresses.ts";
			export { getPersonalIdentityForAddress } from "./src/lib/profile/sync.ts";
			export { readListAgentSettings } from "./src/lib/agent/list-agent-settings.ts";
			export { getMessageThreadForUser } from "./src/lib/email/thread-view.ts";
			export { getMessageWithBodyForUser } from "./src/lib/email/inbound.ts";
			export { detailFromThread } from "./src/components/messages/reader-thread-utils.ts";
			export { interactiveRefusal } from "./src/lib/agent/interactive-model.ts";
			export { loadRowSuggestions } from "./src/lib/agent/auto-read/message-suggestions.ts";
			export { getSummaryState } from "./src/lib/agent/summaries/service.ts";
			export { clearSummaryAvailabilityCache } from "./src/lib/agent/summaries/availability.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export { GET as listMessages } from "./src/app/api/messages/route.ts";
			export { GET as listMailboxes } from "./src/app/api/mailboxes/route.ts";
			export { GET as contactAvatar } from "./src/app/api/contacts/avatar/route.ts";
		`,
		resolveDir: root,
		sourcefile: "parallel-loaders-entry.ts",
	},
	outfile: join(bundleDirectory, "entry.mjs"),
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
const kite = await import(pathToFileURL(join(bundleDirectory, "entry.mjs")).href);

const scratch = makeBundleDirectory("kite-parallel-loaders-dirs-");
after(() => rmSync(scratch, { recursive: true, force: true }));

async function harness(t, { migrations = migrationsDir } = {}) {
	const directory = mkdtempSync(join(tmpdir(), "kite-parallel-loaders-"));
	const database = new kite.SqliteDatabase(join(directory, "kite.sqlite"));
	t.after(() => {
		database.db.close();
		rmSync(directory, { recursive: true, force: true });
	});
	await kite.applyMigrations(database, migrations);
	// Inserted out of name order, so an answer that depended on a different scan order would show.
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES
			('owner', 'owner@b.test', 'hash', 'Owner', 'admin', 1),
			('member', 'member@b.test', 'hash', 'Member', 'user', 1),
			('other', 'other@other.test', 'hash', 'Other', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES
			('d-b', 'owner', 'b.test', 'zone-b', 'active', 1),
			('d-y', 'owner', 'y.test', 'zone-y', 'active', 2),
			('d-a', 'owner', 'a.test', 'zone-a', 'active', 3),
			('d-c', 'owner', 'c.test', 'zone-c', 'pending', 4),
			('d-z', 'owner', 'z.test', 'zone-z', 'active', 5),
			('d-o', 'other', 'other.test', 'zone-o', 'active', 6);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, use_all_domains, disabled, created_at) VALUES
			('hello', 'owner', 'd-b', 'Hello', 'personal', 1, 0, 1),
			('hello-z', 'owner', 'd-z', 'hello', 'shared', 0, 0, 2),
			('plain', 'owner', 'd-b', 'plain', 'shared', 0, 0, 3),
			('team', 'owner', 'd-y', 'team', 'shared', 1, 0, 4),
			('member-box', 'member', 'd-b', 'member', 'personal', 0, 0, 5),
			('other-hello', 'other', 'd-o', 'hello', 'personal', 1, 0, 6);
		INSERT INTO mailbox_aliases (id, mailbox_id, domain_id, local_part, created_at) VALUES
			('alias-sales', 'hello', 'd-a', 'Sales', 1),
			('alias-team-a', 'plain', 'd-a', 'team', 2),
			('alias-p2', 'plain', 'd-z', 'p2', 3);
		INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES
			('share-team', 'team', 'member', 'read_only', 1);
	`);
	return { database, env: { DB: database }, db: kite.createDb(database) };
}

const EXPECTED_ADDRESSES = {
	// Its own domain first, then the owner's other active domains where "hello" is free (z.test has a mailbox of that
	// name, c.test is not active, other.test is another owner's), then its alias.
	hello: ["hello@b.test", "hello@y.test", "hello@a.test", "sales@a.test"],
	"hello-z": ["hello@z.test"],
	plain: ["plain@b.test", "team@a.test", "p2@z.test"],
	// a.test has an alias of that name on another mailbox.
	team: ["team@y.test", "team@b.test", "team@z.test"],
	"member-box": ["member@b.test"],
	"other-hello": ["hello@other.test"],
};

const mailboxRows = (database) =>
	database.db
		.prepare("SELECT id, domain_id AS domainId, local_part AS localPart, use_all_domains AS useAll FROM mailboxes")
		.all()
		.map((row) => ({ id: row.id, domainId: row.domainId, localPart: row.localPart, useAllDomains: row.useAll === 1 }));

test("every mailbox's addresses are the same read one by one or all at once, in the same order", async (t) => {
	const { database, db } = await harness(t);
	const rows = mailboxRows(database);
	for (const mailbox of rows)
		assert.deepEqual(await kite.getMailboxDomainAddresses(db, mailbox), EXPECTED_ADDRESSES[mailbox.id], mailbox.id);
	const all = await kite.getMailboxesDomainAddresses(db, rows);
	assert.deepEqual(Object.fromEntries(all), EXPECTED_ADDRESSES);
	// Any subset answers the same for its mailboxes, also without a use-all-domains mailbox among them.
	const plain = await kite.getMailboxesDomainAddresses(
		db,
		rows.filter((row) => row.id === "plain" || row.id === "member-box"),
	);
	assert.deepEqual(Object.fromEntries(plain), { plain: EXPECTED_ADDRESSES.plain, "member-box": ["member@b.test"] });
	assert.deepEqual(await kite.getMailboxesDomainAddresses(db, []), new Map());
	// A mailbox whose domain is gone has no address.
	assert.deepEqual(
		await kite.getMailboxDomainAddresses(db, { id: "ghost", domainId: "d-gone", localPart: "x", useAllDomains: true }),
		[],
	);
});

test("an account is recognised by any address of its personal mailboxes, and only by those", async (t) => {
	const { db } = await harness(t);
	const owner = await kite.getPersonalIdentityForAddress(db, "owner", "hello@y.test");
	assert.deepEqual(owner, { userId: "owner", name: "Owner", avatarKey: null });
	assert.equal((await kite.getPersonalIdentityForAddress(db, "owner", "sales@a.test"))?.userId, "owner");
	// z.test's "hello" is a shared mailbox, and team@ is not a personal mailbox's.
	assert.equal(await kite.getPersonalIdentityForAddress(db, "owner", "hello@z.test"), null);
	assert.equal(await kite.getPersonalIdentityForAddress(db, "owner", "team@y.test"), null);
	assert.equal(await kite.getPersonalIdentityForAddress(db, "member", "hello@b.test"), null);
	assert.equal((await kite.getPersonalIdentityForAddress(db, "member", "member@b.test"))?.userId, "member");
	assert.equal(await kite.getPersonalIdentityForAddress(db, "nobody", "hello@b.test"), null);
});

test("the list page reads both agent switches in one query and answers as the separate reads did", async (t) => {
	const { database, db } = await harness(t);
	database.db.exec(`
		INSERT INTO mailbox_agent_settings (mailbox_id, ai_disabled, list_summaries, updated_at) VALUES
			('hello', 0, 1, 1),
			('plain', 1, 1, 1),
			('team', 1, 0, 1),
			('hello-z', 0, 0, 1);
	`);
	const settings = await kite.readListAgentSettings(db, ["hello", "plain", "team", "hello-z", "member-box", "hello"]);
	assert.deepEqual([...settings.aiOff].sort(), ["plain", "team"]);
	assert.deepEqual([...settings.listSummaries].sort(), ["hello", "plain"]);
	const none = await kite.readListAgentSettings(db, []);
	assert.deepEqual([none.aiOff.size, none.listSummaries.size], [0, 0]);
	await assert.rejects(kite.readListAgentSettings(db, ["hello", ""]), /A mailbox id is missing/);
});

test("before the AI switch exists no mailbox has AI off, and one-line summaries still read", async (t) => {
	const { database, db } = await harness(t, { migrations: copyMigrationsBefore(scratch, 91) });
	database.db.exec(
		"INSERT INTO mailbox_agent_settings (mailbox_id, list_summaries, updated_at) VALUES ('hello', 1, 1), ('plain', 0, 1)",
	);
	const settings = await kite.readListAgentSettings(db, ["hello", "plain"]);
	assert.deepEqual([...settings.aiOff], []);
	assert.deepEqual([...settings.listSummaries], ["hello"]);
});

test("before one-line summaries exist no row gets a line", async (t) => {
	const { db } = await harness(t, { migrations: copyMigrationsBefore(scratch, 72) });
	const settings = await kite.readListAgentSettings(db, ["hello", "plain"]);
	assert.deepEqual([...settings.aiOff], []);
	assert.equal(settings.listSummaries, null);
});

function seedConversation(database) {
	database.db.exec(`
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, thread_id, created_at) VALUES
			('t-3', 'owner', 'team', 'inbound', 'sam@partner.test', 'team@y.test', 'Re: Plan', 'Three', 'received', 'thread-1', 30),
			('t-1', 'owner', 'team', 'inbound', 'sam@partner.test', 'team@y.test', 'Plan', 'One', 'received', 'thread-1', 10),
			('t-2', 'owner', 'team', 'outbound', 'team@y.test', 'sam@partner.test', 'Re: Plan', 'Two', 'sent', 'thread-1', 20),
			('t-trash', 'owner', 'team', 'inbound', 'sam@partner.test', 'team@y.test', 'Re: Plan', 'Gone', 'trash', 'thread-1', 40),
			('t-draft', 'owner', 'team', 'outbound', 'team@y.test', 'sam@partner.test', 'Re: Plan', 'Draft', 'draft', 'thread-1', 50),
			('t-spam', 'owner', 'team', 'inbound', 'forger@evil.test', 'team@y.test', 'Re: Plan', 'Spam', 'spam', 'thread-1', 60),
			('t-held', 'owner', 'team', 'inbound', 'new@partner.test', 'team@y.test', 'Re: Plan', 'Held', 'screening', 'thread-1', 70),
			('elsewhere', 'owner', 'plain', 'inbound', 'sam@partner.test', 'plain@b.test', 'Re: Plan', 'Other box', 'received', 'thread-1', 80),
			('alone-trash', 'owner', 'team', 'inbound', 'sam@partner.test', 'team@y.test', 'Alone', 'Alone', 'trash', NULL, 90),
			('member-draft', 'member', 'team', 'outbound', 'team@y.test', 'sam@partner.test', 'Mine', 'Mine', 'draft', 'thread-1', 100),
			('orphan', 'owner', NULL, 'inbound', 'sam@partner.test', 'team@y.test', 'Orphan', 'Orphan', 'received', NULL, 110);
		INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, created_at) VALUES
			('att-1', 't-2', 'plan.pdf', 'application/pdf', 10, 'attachments/t-2/att-1', 1);
	`);
}

const OWNER = { id: "owner", email: "owner@b.test", role: "admin" };
const MEMBER = { id: "member", email: "member@b.test", role: "user" };
const OTHER = { id: "other", email: "other@other.test", role: "user" };
const ids = (thread) => thread?.messages.map((message) => message.id);

test("the conversation says which of its messages wait for a Screener decision, as the lists do", async (t) => {
	const { database, env } = await harness(t);
	seedConversation(database);
	const pending = async (id) =>
		(await kite.getMessageThreadForUser(env, OWNER, id, { detail: true })).messages
			.filter((message) => message.screenerPending)
			.map((message) => message.id);
	assert.deepEqual(await pending("t-1"), []);
	assert.deepEqual(await pending("t-held"), ["t-held"]);
	// Inbox mode: such mail is delivered as "received", so only this says that its sender is undecided.
	database.db.exec(
		"INSERT INTO screener_settings (mailbox_id, enabled, mode, created_at, updated_at) VALUES ('team', 1, 'inbox', 1, 1)",
	);
	assert.deepEqual(await pending("t-1"), ["t-1", "t-3"]);
	database.db.exec(`INSERT INTO screener_senders (id, mailbox_id, address, decision, created_at, updated_at)
		VALUES ('s-1', 'team', 'sam@partner.test', 'approved', 1, 1)`);
	assert.deepEqual(await pending("t-1"), []);
});

test("the conversation view shows the same messages to the same people", async (t) => {
	const { database, env } = await harness(t);
	seedConversation(database);
	// Oldest first, without trash, drafts, spam or held mail, and only from the opened message's mailbox.
	const thread = await kite.getMessageThreadForUser(env, OWNER, "t-1");
	assert.equal(thread.threadId, "thread-1");
	assert.deepEqual(ids(thread), ["t-1", "t-2", "t-3"]);
	assert.deepEqual(
		thread.messages.map((message) => message.textBody),
		["One", "Two", "Three"],
	);
	assert.deepEqual(
		thread.messages[1].attachments.map((attachment) => attachment.filename),
		["plan.pdf"],
	);
	assert.equal("rawR2Key" in thread.messages[0], false);
	// Opened spam or held mail is shown in its conversation; opened trash is not (it never was).
	assert.deepEqual(ids(await kite.getMessageThreadForUser(env, OWNER, "t-spam")), ["t-1", "t-2", "t-3", "t-spam"]);
	assert.deepEqual(ids(await kite.getMessageThreadForUser(env, OWNER, "t-held")), ["t-1", "t-2", "t-3", "t-held"]);
	assert.deepEqual(ids(await kite.getMessageThreadForUser(env, OWNER, "t-trash")), ["t-1", "t-2", "t-3"]);
	// A message outside any conversation is shown on its own, whatever its status.
	const alone = await kite.getMessageThreadForUser(env, OWNER, "alone-trash");
	assert.equal(alone.threadId, null);
	assert.deepEqual(ids(alone), ["alone-trash"]);

	// A member the mailbox is shared with read-only sees the same conversation; their own draft opens alone.
	assert.deepEqual(ids(await kite.getMessageThreadForUser(env, MEMBER, "t-3")), ["t-1", "t-2", "t-3"]);
	assert.deepEqual(ids(await kite.getMessageThreadForUser(env, MEMBER, "member-draft")), ["t-1", "t-2", "t-3"]);
	// Another user's draft, a mailbox without a share, a message without a mailbox and an unknown id are not found.
	assert.equal(await kite.getMessageThreadForUser(env, MEMBER, "t-draft"), null);
	assert.equal(await kite.getMessageThreadForUser(env, OWNER, "member-draft"), null);
	assert.equal(await kite.getMessageThreadForUser(env, MEMBER, "elsewhere"), null);
	assert.equal(await kite.getMessageThreadForUser(env, OTHER, "t-1"), null);
	assert.equal(await kite.getMessageThreadForUser(env, OWNER, "orphan"), null);
	assert.equal(await kite.getMessageThreadForUser(env, OWNER, "missing"), null);

	database.db.exec("DELETE FROM mailbox_access WHERE id = 'share-team'");
	assert.equal(await kite.getMessageThreadForUser(env, MEMBER, "t-3"), null);
});

test("suggestion badges leave out mailboxes with AI off, however the switch is passed in", async (t) => {
	const { database, db } = await harness(t);
	seedConversation(database);
	database.db.exec(`
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, created_at) VALUES
			('p-1', 'owner', 'plain', 'inbound', 'sam@partner.test', 'plain@b.test', 'Invoice', 'Pay', 'received', 5);
		INSERT INTO agent_suggestions (id, mailbox_id, message_id, reviewer_user_id, kind, title, payload, created_at) VALUES
			('s-1', 'team', 't-1', 'owner', 'summary', 'Summary', '{"text":"Hi"}', 1),
			('s-2', 'team', 't-3', 'owner', 'reply', 'Reply', '{}', 1),
			('s-3', 'plain', 'p-1', 'owner', 'summary', 'Summary', '{"text":"Hi"}', 1);
		INSERT INTO mailbox_agent_settings (mailbox_id, ai_disabled, updated_at) VALUES ('plain', 1, 1);
	`);
	const mailboxes = [
		{ id: "team", permission: "full_access" },
		{ id: "plain", permission: "full_access" },
		{ id: "hello", permission: "read_only" },
	];
	const rows = [
		{ id: "t-3", mailboxId: "team", threadId: "thread-1" },
		{ id: "p-1", mailboxId: "plain", threadId: null },
	];
	// The conversation row stands for t-1 and t-3, so it carries both of their suggestions.
	const threads = new Map([["thread-1\u001fteam", ["t-1", "t-3"]]]);
	const kinds = (badges, id) => (badges(id).agentSuggestions ?? []).map((badge) => badge.kind).sort();
	for (const aiOff of [undefined, new Set(["plain"]), Promise.resolve(new Set(["plain"]))]) {
		const badges = await kite.loadRowSuggestions(db, mailboxes, rows, threads, null, aiOff);
		assert.deepEqual(kinds(badges, "t-3"), ["reply", "summary"]);
		assert.deepEqual(kinds(badges, "p-1"), []);
	}
	// With the switch off again the badge is back; a read-only mailbox never has badges.
	database.db.exec("UPDATE mailbox_agent_settings SET ai_disabled = 0");
	assert.deepEqual(kinds(await kite.loadRowSuggestions(db, mailboxes, rows, threads), "p-1"), ["summary"]);
	const readOnly = await kite.loadRowSuggestions(db, [{ id: "team", permission: "read_only" }], rows, threads);
	assert.deepEqual(kinds(readOnly, "t-3"), []);
});

test("a refused request answers with the first refusal, whatever the reads after it do", async () => {
	const failing = () => {
		const promise = Promise.reject(new Error("read failed"));
		promise.catch(() => {});
		return promise;
	};
	const config = (overrides = {}) => Promise.resolve({ provider: "cloudflare", keyUnreadable: false, ...overrides });
	const env = {};
	const refusal = (enabled, aiOff, providerConfig) =>
		kite.interactiveRefusal(env, "box", {
			checks: { enabled, config: providerConfig },
			mailboxAiOff: aiOff,
		});
	assert.equal(await refusal(Promise.resolve(false), failing(), failing()), "assistant_disabled");
	assert.equal(await refusal(Promise.resolve(true), Promise.resolve(true), failing()), "mailbox_ai_off");
	assert.equal(
		await refusal(Promise.resolve(true), Promise.resolve(false), config({ keyUnreadable: true })),
		"provider_key_unreadable",
	);
	assert.equal(await refusal(Promise.resolve(true), Promise.resolve(false), config()), null);
	// A read that is reached and fails still fails the request, as it did when the reads ran one after another.
	await assert.rejects(refusal(failing(), Promise.resolve(false), config()), /read failed/);
	await assert.rejects(refusal(Promise.resolve(true), failing(), config()), /read failed/);
	await assert.rejects(refusal(Promise.resolve(true), Promise.resolve(false), failing()), /read failed/);
});

test("round trips: a slow step outside the database never adds one, and a real chain is never hidden", async () => {
	const statement = { bind: () => statement, all: async () => [] };
	const held = countWaves({ prepare: () => statement }, { latency: 5 });
	const read = (sql) => held.database.prepare(sql).bind().all();
	let busy = 2;
	// Two reads issued together, with something slow between them in two of the three runs (a busy CI machine): in
	// those the second read starts after the first answered and looks like a second round trip.
	const together = await held.measure(async () => {
		const first = read("select 1");
		if (busy-- > 0) await new Promise((resolve) => setTimeout(resolve, 30));
		await Promise.all([first, read("select 2")]);
	});
	assert.deepEqual([together.roundTrips, together.calls], [1, 2]);
	const chain = await held.measure(async () => {
		await read("select 1");
		await read("select 2");
	});
	assert.equal(chain.roundTrips, 2);
});

// Round trips: each loader below is measured against a stand-in database that holds every call as long as a round
// trip, so calls issued together share a wave and a call waiting on another's answer starts a new one. Caches that
// live for an isolate are warmed by a first request, as they are on a server that has answered before.
async function waveHarness(t) {
	const { database, env } = await harness(t);
	seedConversation(database);
	const waves = countWaves(database);
	const traced = { DB: waves.database, KITE_RUNTIME: "node" };
	globalThis.__kiteNodeEnv = traced;
	t.after(() => {
		delete globalThis.__kiteNodeEnv;
	});
	const session = await kite.createSession(env, "owner");
	const get = (handler, path) => () =>
		handler(new Request(`https://kite.test${path}`, { headers: { Authorization: `Bearer ${session}` } }));
	const measure = async (work) => {
		await work();
		return waves.measure(work);
	};
	return { database, env: traced, get, measure };
}

const atDepth = (measured, depth) => measured.log.filter((entry) => entry.depth === depth).map((entry) => entry.sql);
const trips = (measured) => {
	if (process.env.KITE_SHOW_ROUND_TRIPS) console.log(JSON.stringify(measured.log, null, 1));
	return measured.roundTrips;
};

test("with detail, the reader's one request answers what the separate detail call answered", async (t) => {
	const { database, env } = await harness(t);
	seedConversation(database);
	database.db.exec(`
		INSERT INTO contacts (id, user_id, email, display_name, avatar_key, source, created_at) VALUES
			('c-sam', 'owner', 'sam@partner.test', 'Sam Partner', 'avatars/sam', 'manual', 1);
		INSERT INTO outbound_jobs (id, message_id, user_id, status, payload, error, created_at, updated_at) VALUES
			('job-2', 't-2', 'owner', 'failed', '{}', 'Refused', 1, 1);
		UPDATE messages SET status = 'failed' WHERE id = 't-2';
	`);
	const compare = async (user, id) => {
		const detail = await kite.getMessageWithBodyForUser(env, user, id);
		const thread = await kite.getMessageThreadForUser(env, user, id, { detail: true });
		const plain = await kite.getMessageThreadForUser(env, user, id);
		// The conversation is the one the plain request lists.
		assert.deepEqual(ids(thread), ids(plain));
		const built = kite.detailFromThread(id, thread);
		assert.equal(built.message.id, id);
		for (const key of ["subject", "status", "fromContactName", "toContactName", "spoofedContact", "sendState"])
			assert.deepEqual(built.message[key], detail.message[key], key);
		assert.deepEqual(built.body, { textBody: detail.body.textBody, htmlBody: detail.body.htmlBody });
		assert.deepEqual(
			built.attachments.map((attachment) => attachment.id),
			detail.attachments.map((attachment) => attachment.id),
		);
		assert.equal(built.unsubscribeUrl, detail.unsubscribeUrl);
		assert.deepEqual(built.mailingList, detail.mailingList);
		return thread;
	};
	const opened = await compare(OWNER, "t-1");
	assert.equal(opened.opened.message, undefined);
	assert.equal(opened.messages[0].fromContactHasAvatar, true);
	await compare(MEMBER, "t-3");
	// A failed send carries its state, as the detail call does.
	assert.equal((await compare(OWNER, "t-2")).opened.sendState?.status, "failed");
	// Trash is no part of its conversation, so the trashed message comes back on its own.
	const trashed = await compare(OWNER, "t-trash");
	assert.equal(trashed.opened.message.id, "t-trash");
	await compare(OWNER, "alone-trash");
	await compare(MEMBER, "member-draft");
	// What the plain request does not find, the detail request does not either.
	for (const [user, id] of [
		[MEMBER, "t-draft"],
		[OTHER, "t-1"],
		[OWNER, "missing"],
	])
		assert.equal(await kite.getMessageThreadForUser(env, user, id, { detail: true }), null);
});

test("round trips: the conversation view reads the message and its conversation together", async (t) => {
	const { env, measure } = await waveHarness(t);
	// The opened message and its conversation, then the access check with everything else.
	const opened = await measure(() => kite.getMessageThreadForUser(env, OWNER, "t-1"));
	assert.deepEqual(ids(opened.result), ["t-1", "t-2", "t-3"]);
	assert.equal(trips(opened), 2);
	const [message, conversation, ...more] = atDepth(opened, 1);
	assert.equal(more.length, 0);
	assert.match(message, /^select "mailbox_id", "user_id", "thread_id", "status", .* from "messages"/);
	assert.match(conversation, /^select "messages"\."id".* from "messages" inner join "messages" "opened"/);
	// A message that is not found answers after that first round trip, and one in a mailbox the user cannot read
	// after the second, with no body object read.
	const missing = await measure(() => kite.getMessageThreadForUser(env, OWNER, "missing"));
	assert.equal(missing.result, null);
	assert.deepEqual([trips(missing), missing.calls], [1, 2]);
	const denied = await measure(() => kite.getMessageThreadForUser(env, OTHER, "t-1"));
	assert.equal(denied.result, null);
	assert.equal(trips(denied), 2);
	// The reader's request with the rest of the opened message is no longer: its reads join the second round trip.
	const detail = await measure(() => kite.getMessageThreadForUser(env, OWNER, "t-1", { detail: true }));
	assert.ok(detail.result.opened);
	assert.equal(trips(detail), 2);
});

test("round trips: the message list", async (t) => {
	const { database, get, measure } = await waveHarness(t);
	const list = async (query) => {
		const measured = await measure(get(kite.listMessages, `/api/messages?${query}`));
		assert.equal(measured.result.status, 200);
		return trips(measured);
	};
	// Session, mailbox scope, the page (with its rows), then every loader together.
	assert.equal(await list("status=received&mailboxId=team"), 4);
	// In conversation view attachments and suggestions also wait for the members of each conversation.
	assert.equal(await list("status=received&mailboxId=team&group=thread"), 5);
	assert.equal(await list("status=received&group=thread"), 5);
	// With one-line summaries on, the lines wait for the switch that turns them on.
	database.db.exec("INSERT INTO mailbox_agent_settings (mailbox_id, list_summaries, updated_at) VALUES ('team', 1, 1)");
	assert.equal(await list("status=received&mailboxId=team"), 5);
});

test("round trips: the mailbox list and a sender picture", async (t) => {
	const { get, measure } = await waveHarness(t);
	// Session, mailbox scope, then every mailbox's settings and addresses together.
	const mailboxes = await measure(get(kite.listMailboxes, "/api/mailboxes"));
	assert.equal(mailboxes.result.status, 200);
	assert.equal(trips(mailboxes), 3);
	// Session, access, the account with its personal mailboxes and the contact, then their addresses.
	const avatar = await measure(
		get(kite.contactAvatar, "/api/contacts/avatar?mailboxId=team&address=sam%40partner.test"),
	);
	assert.equal(avatar.result.status, 404);
	assert.equal(trips(avatar), 4);
});

test("round trips: the summary state", async (t) => {
	const { database, env, measure } = await waveHarness(t);
	const state = (target, id = "t-1") =>
		measure(() => kite.getSummaryState(target, OWNER, id, { scope: "thread", language: null }));
	// No provider and no summary ever made: the message with the settings, then the access check with the mailbox's
	// AI switch, and nothing more to read.
	const unconfigured = await state(env);
	assert.equal(unconfigured.result.reason, "no_provider");
	assert.equal(unconfigured.result.summary, null);
	assert.equal(trips(unconfigured), 2);
	// Once a summary is stored (the isolate's flag is cleared here; it lives 30 seconds), the cached one is read too,
	// after the covered messages.
	database.db.exec(`
		INSERT INTO ai_summaries (id, mailbox_id, kind, thread_key, text, coverage_digest, source, created_at, updated_at)
		VALUES ('s-1', 'plain', 'thread', 'other-thread', '{}', 'digest', 'model', 1, 1)
	`);
	kite.clearSummaryAvailabilityCache();
	const stored = await state(env);
	assert.equal(stored.result.reason, "no_provider");
	assert.equal(trips(stored), 3);
	// With the assistant off nothing about the message is read, from a flag the isolate keeps: every id, even an
	// unknown one, gets the same answer, so it tells nothing.
	database.db.exec(`
		INSERT OR IGNORE INTO app_settings (id, updated_at) VALUES ('default', 1);
		UPDATE app_settings SET agent_enabled = 0 WHERE id = 'default';
	`);
	kite.clearSummaryAvailabilityCache();
	for (const id of ["t-1", "missing"]) {
		const off = await state(env, id);
		assert.equal(off.result.reason, "assistant_off");
		assert.deepEqual([trips(off), off.calls], [0, 0]);
	}
	database.db.exec("UPDATE app_settings SET agent_enabled = 1 WHERE id = 'default'");
	kite.clearSummaryAvailabilityCache();
	// A compatible provider also needs the external-provider opt-in, read once after the provider.
	const compatible = { ...env, AI_BASE_URL: "https://models.example.test/v1", AI_API_KEY: "test-key" };
	globalThis.__kiteNodeEnv = compatible;
	const external = await state(compatible);
	assert.equal(external.result.reason, "external_provider_not_allowed");
	assert.equal(trips(external), 4);
});
