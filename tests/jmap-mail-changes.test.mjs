import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { bundleModules, root } from "./support/modules-bundle.mjs";
import { limitBoundParameters } from "./support/jmap-database.mjs";

/**
 * The mail change log (B2 of the macOS plan, migration 0120) behind Email/changes, Thread/changes, Mailbox/changes and
 * Identity/changes: the real JMAP processor, triggers, pruning and backup restore on a migrated SQLite database.
 */
const lib = await bundleModules(
	"kite-mail-changes-",
	[
		["SqliteDatabase", "server/runtime/sqlite-database.ts"],
		["applyMigrations", "server/runtime/migrate.ts"],
		["getDb", "src/db/index.ts"],
		["processRequest", "src/lib/jmap/processor.ts"],
		["pruneMailChanges", "src/lib/maintenance/pruning.ts"],
		["exportDatabaseRecords, restoreDatabaseRecords", "src/lib/backups/export.ts"],
		["signMailState, MAILBOX_COUNT_PROPERTIES", "src/lib/jmap/changes-utils.ts"],
	],
	// The JMAP processor reaches many gated utility files this test never calls; tests/jmap-changes-utils.test.mjs
	// covers the gated changes-utils.ts.
	{ sourcemap: false },
);

for (const level of ["info", "warn", "error"]) console[level] = () => {};

const DAY = 86_400_000;
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];

/**
 * Two users: `owner` (admin) owns the personal mailbox `mbx-own` and the shared mailbox `mbx-team`; `member` reads
 * `mbx-team` through `mailbox_access` and owns `mbx-member`, which the owner cannot read.
 */
async function fixture(t) {
	const database = new lib.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await lib.applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES
			('owner', 'owner@example.com', 'hash', 'Owner', 'admin', 1, 1),
			('member', 'member@example.com', 'hash', 'Member', 'user', 0, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('domain-1', 'owner', 'example.com', 'zone-1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, use_all_domains, created_at) VALUES
			('mbx-own', 'owner', 'domain-1', 'owner', 'personal', 0, 1),
			('mbx-team', 'owner', 'domain-1', 'team', 'shared', 0, 1),
			('mbx-member', 'member', 'domain-1', 'member', 'personal', 0, 1);
		INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES
			('acc-1', 'mbx-team', 'member', 'full_access', 1);
	`);
	const env = { DB: database };
	const context = (userId, mailboxIds = null) => {
		const role = userId === "owner" ? "admin" : "user";
		const email = `${userId}@example.com`;
		return {
			env,
			db: lib.getDb(env),
			auth: { userId, email, scopes: ["jmap"], mailboxIds, user: { id: userId, email, role, disabled: false } },
			accountId: userId,
			origin: "https://kite.test",
			createdIds: {},
		};
	};
	const call = async (ctx, name, args = {}) => {
		const response = await lib.processRequest(ctx, {
			using: USING,
			methodCalls: [[name, { accountId: ctx.accountId, ...args }, "c"]],
		});
		const [[method, result]] = response.methodResponses;
		return method === "error" ? { error: result } : result;
	};
	let counter = 0;
	const insert = (row = {}) => {
		const id = row.id ?? `m-${String(++counter).padStart(5, "0")}`;
		const values = {
			id,
			user_id: "owner",
			mailbox_id: "mbx-own",
			direction: "inbound",
			from_addr: "Maya <maya@acme.test>",
			to_addr: "owner@example.com",
			subject: `Message ${id}`,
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
	};
	const run = (sql, ...params) => database.db.prepare(sql).run(...params);
	const owner = context("owner");
	const member = context("member");
	/** The state Email/get answers, which every /changes call continues from. */
	const state = async (ctx) => (await call(ctx, "Email/get", { ids: [] })).state;
	/** Every page of a /changes method from `since`, until hasMoreChanges is false. */
	const walk = async (ctx, name, since, args = {}) => {
		const pages = [];
		let from = since;
		for (let guard = 0; guard < 100; guard++) {
			const page = await call(ctx, name, { sinceState: from, ...args });
			if (page.error) return { error: page.error, pages };
			pages.push(page);
			if (!page.hasMoreChanges) break;
			from = page.newState;
		}
		const union = (key) => pages.flatMap((page) => page[key]);
		return { pages, created: union("created"), updated: union("updated"), destroyed: union("destroyed") };
	};
	/** A state's parts, and a state signed as this install signs. */
	const parse = (value) => {
		const match = /^([0-9a-f]{16})-([0-9]+)-([0-9a-f]{12})-[0-9a-f]{24}$/.exec(value);
		return match && { epoch: match[1], seq: Number(match[2]), fingerprint: match[3] };
	};
	const sign = (parts) =>
		lib.signMailState(database.db.prepare("SELECT secret FROM mail_change_state").get().secret, parts);
	return { database, env, context, call, insert, run, owner, member, state, walk, parse, sign };
}

const sorted = (list) => [...list].sort();

test("one state for emails, threads and mailboxes, moved by the account's own mailboxes only", async (t) => {
	const { call, insert, run, owner, member, state, parse } = await fixture(t);
	const start = await state(owner);
	assert.ok(parse(start), start);
	assert.equal((await call(owner, "Mailbox/get", { ids: [] })).state, start);
	assert.equal((await call(owner, "Thread/get", { ids: [] })).state, start);
	assert.equal(await state(owner), start, "reading never moves the state");

	insert({ mailbox_id: "mbx-member", user_id: "member" });
	assert.equal(await state(owner), start, "mail the owner cannot read leaves the owner's state alone");
	const id = insert();
	const after = await state(owner);
	assert.notEqual(after, start);
	assert.equal(parse(after).seq > parse(start).seq, true);

	// The spam score and the connected account are part of nothing JMAP answers: no new state.
	run("UPDATE messages SET spam_score = 3, external_account_id = NULL WHERE id = ?", id);
	assert.equal(await state(owner), after);
	// Snoozing and the stored sender signals are, through urn:kite:app (migration 0121).
	run("UPDATE messages SET snoozed_until = 99 WHERE id = ?", id);
	const snoozed = await state(owner);
	assert.notEqual(snoozed, after);
	run("UPDATE messages SET spam_signals = '[]' WHERE id = ?", id);
	const signalled = await state(owner);
	assert.notEqual(signalled, snoozed);
	run("UPDATE messages SET read = 1 WHERE id = ?", id);
	assert.notEqual(await state(owner), signalled);
	// The member reads the team mailbox, not the owner's own.
	const memberStart = await state(member);
	insert();
	assert.equal(await state(member), memberStart);
	insert({ mailbox_id: "mbx-team" });
	assert.notEqual(await state(member), memberStart);
});

test("Email/changes: created, updated and destroyed, folded over the window", async (t) => {
	const { call, insert, run, owner, state } = await fixture(t);
	const kept = insert();
	const gone = insert();
	const start = await state(owner);
	const fresh = insert();
	const brief = insert();
	run("UPDATE messages SET read = 1, starred = 1 WHERE id = ?", kept);
	run("UPDATE messages SET status = 'archived' WHERE id = ?", fresh);
	run("DELETE FROM messages WHERE id = ?", gone);
	run("DELETE FROM messages WHERE id = ?", brief);
	const changes = await call(owner, "Email/changes", { sinceState: start });
	assert.equal(changes.oldState, start);
	assert.equal(changes.newState, await state(owner));
	assert.equal(changes.hasMoreChanges, false);
	assert.deepEqual(changes.created, [fresh]);
	assert.deepEqual(changes.updated, [kept]);
	assert.deepEqual(changes.destroyed, [gone]);

	const quiet = await call(owner, "Email/changes", { sinceState: changes.newState });
	assert.deepEqual([quiet.created, quiet.updated, quiet.destroyed, quiet.newState], [[], [], [], changes.newState]);
});

test("Email/changes pages by maxChanges, and every page continues where the last ended", async (t) => {
	const { call, insert, run, owner, state, walk } = await fixture(t);
	const start = await state(owner);
	const ids = Array.from({ length: 23 }, () => insert({ mailbox_id: "mbx-own" }));
	const team = Array.from({ length: 9 }, () => insert({ mailbox_id: "mbx-team" }));
	run("UPDATE messages SET read = 1 WHERE id = ?", ids[0]);
	const all = await walk(owner, "Email/changes", start, { maxChanges: 5 });
	assert.ok(all.pages.length >= 7, `${all.pages.length} pages`);
	for (const page of all.pages)
		assert.ok(page.created.length + page.updated.length + page.destroyed.length <= 5, JSON.stringify(page));
	assert.deepEqual(sorted(new Set([...all.created, ...all.updated])), sorted([...ids, ...team]));
	assert.equal(all.pages.at(-1).newState, await state(owner));

	assert.equal(
		(await call(owner, "Email/changes", { sinceState: start, maxChanges: 0 })).error.type,
		"invalidArguments",
	);
	assert.equal(
		(await call(owner, "Email/changes", { sinceState: start, maxChanges: 2.5 })).error.type,
		"invalidArguments",
	);
	assert.equal((await call(owner, "Email/changes", {})).error.type, "invalidArguments");
	const capped = await call(owner, "Email/changes", { sinceState: start, maxChanges: 1_000_000 });
	assert.equal(capped.hasMoreChanges, false);
});

test("Screener mail and other users' drafts stay out; an approved message arrives as created", async (t) => {
	const { call, insert, run, owner, member, state } = await fixture(t);
	const ownerStart = await state(owner);
	const memberStart = await state(member);
	const held = insert({ mailbox_id: "mbx-team", status: "screening" });
	const draft = insert({ mailbox_id: "mbx-team", user_id: "member", status: "draft", direction: "outbound" });
	const mine = insert({ mailbox_id: "mbx-team", user_id: "owner", status: "draft", direction: "outbound" });
	run("UPDATE messages SET subject = 'Edited' WHERE id = ?", draft);
	const ownerView = await call(owner, "Email/changes", { sinceState: ownerStart });
	assert.deepEqual([ownerView.created, ownerView.updated, ownerView.destroyed], [[mine], [], []]);
	const memberView = await call(member, "Email/changes", { sinceState: memberStart });
	assert.deepEqual([memberView.created, memberView.updated, memberView.destroyed], [[draft], [], []]);

	run("UPDATE messages SET status = 'received' WHERE id = ?", held);
	run("DELETE FROM messages WHERE id = ?", draft);
	const approved = await call(owner, "Email/changes", { sinceState: ownerView.newState });
	assert.deepEqual([approved.created, approved.updated, approved.destroyed], [[held], [], []]);
	const threads = await call(owner, "Thread/changes", { sinceState: ownerView.newState });
	assert.deepEqual([threads.created, threads.updated, threads.destroyed], [[held], [], []]);
	const memberGone = await call(member, "Email/changes", { sinceState: memberView.newState });
	assert.deepEqual(memberGone.destroyed, [draft]);
	assert.ok(!memberGone.updated.includes(draft));
});

test("a shared message that becomes its author's draft again is gone for everyone else, and back when sent", async (t) => {
	const { call, insert, run, owner, member, state } = await fixture(t);
	const sent = insert({ mailbox_id: "mbx-team", user_id: "owner", status: "sent", direction: "outbound" });
	const memberStart = await state(member);
	const ownerStart = await state(owner);
	// Undo send puts the message back into its author's drafts.
	run("UPDATE messages SET status = 'draft' WHERE id = ?", sent);
	const gone = await call(member, "Email/changes", { sinceState: memberStart });
	assert.deepEqual([gone.created, gone.updated, gone.destroyed], [[], [], [sent]]);
	const author = await call(owner, "Email/changes", { sinceState: ownerStart });
	assert.deepEqual([author.created, author.updated, author.destroyed], [[], [sent], []]);
	run("UPDATE messages SET status = 'sent' WHERE id = ?", sent);
	const back = await call(member, "Email/changes", { sinceState: gone.newState });
	assert.deepEqual([back.created, back.updated, back.destroyed], [[sent], [], []]);
	const threads = await call(member, "Thread/changes", { sinceState: memberStart, maxChanges: 1 });
	assert.deepEqual([threads.created, threads.updated, threads.destroyed], [[], [], [sent]]);
});

test("Thread/changes pages agree: messages created and deleted across page boundaries", async (t) => {
	const { insert, run, owner, state, walk } = await fixture(t);
	const old = insert({ thread_id: "thr-a" });
	const start = await state(owner);
	// A new conversation of two, one of them deleted again.
	const b = insert({ thread_id: "thr-t" });
	insert({ thread_id: "thr-t" });
	run("DELETE FROM messages WHERE id = ?", b);
	// A reply to an existing conversation whose first message is then deleted: it existed all along.
	insert({ thread_id: "thr-a" });
	run("DELETE FROM messages WHERE id = ?", old);
	// A message moved to another conversation, as a send gives a queued message its own thread.
	const moved = insert({ thread_id: "thr-q" });
	const one = await walk(owner, "Thread/changes", start);
	run("UPDATE messages SET thread_id = 'thr-r' WHERE id = ?", moved);
	const paged = await walk(owner, "Thread/changes", start, { maxChanges: 1 });
	const whole = await walk(owner, "Thread/changes", start);
	assert.deepEqual(
		[sorted(whole.created), sorted(whole.updated), sorted(whole.destroyed)],
		[["thr-r", "thr-t"], ["thr-a"], []],
	);
	assert.ok(one.created.includes("thr-q"));
	// Page by page, a thread is never created after it was reported, and never updated before it was created.
	const seen = new Map();
	for (const page of paged.pages) {
		for (const id of page.created) {
			assert.ok(!seen.has(id) || seen.get(id) === "destroyed", `${id} created after ${seen.get(id)}`);
			seen.set(id, "created");
		}
		for (const id of page.updated) seen.set(id, "updated");
		for (const id of page.destroyed) seen.set(id, "destroyed");
	}
	assert.equal(seen.get("thr-t"), "updated");
	assert.equal(seen.get("thr-a"), "updated");
	assert.equal(seen.get("thr-q"), "destroyed");
	assert.equal(seen.get("thr-r"), "created");
});

test("Thread/changes: a new conversation is created, a reply updates it, its last message destroys it", async (t) => {
	const { call, insert, run, owner, state } = await fixture(t);
	const root = insert({ thread_id: "thr-old" });
	const start = await state(owner);
	const reply = insert({ thread_id: "thr-old" });
	const first = insert({ thread_id: "thr-new" });
	insert({ thread_id: "thr-new" });
	insert({ thread_id: "thr-held", status: "screening" });
	const changes = await call(owner, "Thread/changes", { sinceState: start });
	assert.deepEqual(changes.created, ["thr-new"]);
	assert.deepEqual(changes.updated, ["thr-old"]);
	assert.deepEqual(changes.destroyed, []);

	run("DELETE FROM messages WHERE id IN (?, ?)", root, reply);
	run("UPDATE messages SET thread_id = 'thr-moved' WHERE id = ?", first);
	const later = await call(owner, "Thread/changes", { sinceState: changes.newState });
	assert.deepEqual(sorted(later.destroyed), ["thr-old"]);
	assert.deepEqual(sorted(later.updated), ["thr-new"]);
	assert.deepEqual(later.created, ["thr-moved"]);
	assert.equal(
		(await call(owner, "Thread/changes", { sinceState: start, maxChanges: -1 })).error.type,
		"invalidArguments",
	);
});

test("Mailbox/changes: counts of the mailboxes mail changed in, and folders created, renamed and removed", async (t) => {
	const { call, insert, run, owner, state } = await fixture(t);
	run("INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES ('fld-a', 'owner', 'mbx-own', 'A', 1)");
	const start = await state(owner);
	insert();
	const counts = await call(owner, "Mailbox/changes", { sinceState: start });
	const own = [
		"mbx-own",
		"mbx-own~inbox",
		"mbx-own~sent",
		"mbx-own~drafts",
		"mbx-own~archive",
		"mbx-own~junk",
		"mbx-own~trash",
	];
	assert.deepEqual(sorted(counts.updated), sorted([...own, "mbx-own~f~fld-a"]));
	assert.deepEqual([counts.created, counts.destroyed], [[], []]);
	assert.deepEqual(counts.updatedProperties, lib.MAILBOX_COUNT_PROPERTIES);
	assert.equal(counts.newState, await state(owner));

	run("INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES ('fld-b', 'owner', 'mbx-own', 'B', 1)");
	run("UPDATE folders SET name = 'Renamed' WHERE id = 'fld-a'");
	const folders = await call(owner, "Mailbox/changes", { sinceState: counts.newState });
	assert.deepEqual(folders.created, ["mbx-own~f~fld-b"]);
	assert.ok(folders.updated.includes("mbx-own~f~fld-a"));
	assert.equal(folders.updatedProperties, null, "a rename is more than counts");
	run("DELETE FROM folders WHERE id = 'fld-b'");
	const removed = await call(owner, "Mailbox/changes", { sinceState: folders.newState });
	assert.deepEqual(removed.destroyed, ["mbx-own~f~fld-b"]);
	const both = await call(owner, "Mailbox/changes", { sinceState: counts.newState });
	assert.ok(!both.created.includes("mbx-own~f~fld-b") && !both.destroyed.includes("mbx-own~f~fld-b"));

	// A rename of the mailbox itself changes its name: all its JMAP mailboxes, every property.
	run("UPDATE mailboxes SET display_name = 'Owner' WHERE id = 'mbx-own'");
	const renamed = await call(owner, "Mailbox/changes", { sinceState: removed.newState });
	assert.ok(renamed.updated.includes("mbx-own"));
	assert.equal(renamed.updatedProperties, null);
});

test("Mailbox/changes pages by Kite mailbox when maxChanges is small, and refuses a limit below one mailbox", async (t) => {
	const { call, insert, owner, state, walk } = await fixture(t);
	const start = await state(owner);
	insert({ mailbox_id: "mbx-own" });
	insert({ mailbox_id: "mbx-team" });
	insert({ mailbox_id: "mbx-own" });
	const all = await walk(owner, "Mailbox/changes", start, { maxChanges: 7 });
	// Each page is one Kite mailbox's seven JMAP mailboxes, in the order the log first touched them.
	assert.deepEqual(
		all.pages.map((page) => page.updated.filter((id) => !id.includes("~"))),
		[["mbx-own"], ["mbx-team"], ["mbx-own"]],
	);
	for (const page of all.pages) assert.equal(page.updated.length, 7);
	assert.equal(all.pages.at(-1).newState, await state(owner));
	const tooSmall = await call(owner, "Mailbox/changes", { sinceState: start, maxChanges: 3 });
	assert.equal(tooSmall.error.type, "cannotCalculateChanges");
});

test("access: nothing from mailboxes the account cannot read, and a change in who reads what ends the state", async (t) => {
	const { call, insert, run, context, owner, member, state } = await fixture(t);
	const memberStart = await state(member);
	const secret = insert({ mailbox_id: "mbx-own" });
	const shared = insert({ mailbox_id: "mbx-team" });
	const changes = await call(member, "Email/changes", { sinceState: memberStart });
	assert.deepEqual(changes.created, [shared]);
	const mailboxes = await call(member, "Mailbox/changes", { sinceState: memberStart });
	assert.ok(
		mailboxes.updated.every((id) => id.startsWith("mbx-team")),
		mailboxes.updated.join(),
	);
	// A move out of the team mailbox into one the member cannot read is a destroy for the member.
	run("UPDATE messages SET mailbox_id = 'mbx-own' WHERE id = ?", shared);
	const moved = await call(member, "Email/changes", { sinceState: changes.newState });
	assert.deepEqual([moved.created, moved.updated, moved.destroyed], [[], [], [shared]]);
	assert.ok(!JSON.stringify(moved).includes(secret));

	// A permission change is the mailbox's rights: the state still continues.
	run("UPDATE mailbox_access SET permission = 'read_only' WHERE id = 'acc-1'");
	const rights = await call(member, "Mailbox/changes", { sinceState: moved.newState });
	assert.ok(rights.updated.includes("mbx-team"));
	assert.equal(rights.updatedProperties, null);
	// Losing or gaining a mailbox does not.
	const before = await state(member);
	run("DELETE FROM mailbox_access WHERE id = 'acc-1'");
	for (const method of ["Email/changes", "Thread/changes", "Mailbox/changes"])
		assert.equal((await call(member, method, { sinceState: before })).error.type, "cannotCalculateChanges", method);
	const without = await state(member);
	run(
		"INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES ('acc-2', 'mbx-team', 'member', 'read_only', 2)",
	);
	assert.equal((await call(member, "Email/changes", { sinceState: without })).error.type, "cannotCalculateChanges");

	// An API key limited to one mailbox sees that mailbox's changes only.
	const limited = context("owner", ["mbx-team"]);
	const limitedStart = await state(limited);
	insert({ mailbox_id: "mbx-own" });
	const teamOnly = insert({ mailbox_id: "mbx-team" });
	const limitedChanges = await call(limited, "Email/changes", { sinceState: limitedStart });
	assert.deepEqual(limitedChanges.created, [teamOnly]);
	// A state of another account (or a forged one) proves nothing: its mailboxes do not match.
	assert.equal((await call(owner, "Email/changes", { sinceState: limitedStart })).error.type, "cannotCalculateChanges");
	assert.equal((await call(owner, "Email/changes", { sinceState: "[]" })).error.type, "cannotCalculateChanges");
});

test("a mailbox created after the state is reported as created, without a full sync", async (t) => {
	const { call, insert, run, owner, state } = await fixture(t);
	const start = await state(owner);
	run(
		"INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, use_all_domains, created_at) VALUES ('mbx-new', 'owner', 'domain-1', 'new', 'personal', 0, 2)",
	);
	const first = insert({ mailbox_id: "mbx-new" });
	const mailboxes = await call(owner, "Mailbox/changes", { sinceState: start });
	assert.ok(
		mailboxes.created.includes("mbx-new") && mailboxes.created.includes("mbx-new~inbox"),
		JSON.stringify(mailboxes),
	);
	assert.ok(!mailboxes.updated.some((id) => id.startsWith("mbx-new")));
	// Mailbox/get numbers sortOrder by position, so the mailboxes it read before are reported in full too.
	assert.ok(mailboxes.updated.includes("mbx-own") && mailboxes.updated.includes("mbx-team"), JSON.stringify(mailboxes));
	assert.equal(mailboxes.updatedProperties, null);
	const emails = await call(owner, "Email/changes", { sinceState: start });
	assert.deepEqual(emails.created, [first]);
	// From the new state on, the new mailbox is simply one of the account's.
	insert({ mailbox_id: "mbx-new" });
	assert.equal((await call(owner, "Email/changes", { sinceState: emails.newState })).created.length, 1);
	// Removing a mailbox does end the state.
	const before = await state(owner);
	run("DELETE FROM mailboxes WHERE id = 'mbx-new'");
	assert.equal((await call(owner, "Email/changes", { sinceState: before })).error.type, "cannotCalculateChanges");
});

test("Mailbox/changes reads a long folder history a page at a time", async (t) => {
	const { run, owner, state, walk } = await fixture(t);
	run("INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES ('fld-1', 'owner', 'mbx-own', 'F', 1)");
	const start = await state(owner);
	for (let index = 0; index < 120; index++) run("UPDATE folders SET name = ? WHERE id = 'fld-1'", `F${index}`);
	const paged = await walk(owner, "Mailbox/changes", start, { maxChanges: 20 });
	assert.equal(paged.error, undefined);
	assert.ok(paged.pages.length > 1, `${paged.pages.length} pages`);
	assert.ok(paged.updated.includes("mbx-own~f~fld-1"));
	assert.equal(paged.pages.at(-1).newState, await state(owner));
});

test("a state is bound to the user it was issued to, even for the same mailboxes", async (t) => {
	const { call, context, state } = await fixture(t);
	const owner = context("owner", ["mbx-team"]);
	const member = context("member", ["mbx-team"]);
	const ownerState = await state(owner);
	assert.notEqual(ownerState, await state(member));
	assert.equal((await call(member, "Email/changes", { sinceState: ownerState })).error.type, "cannotCalculateChanges");
	assert.equal((await call(owner, "Email/changes", { sinceState: ownerState })).error, undefined);
});

test("pruning ends only the states that need a pruned row, and keeps a quiet account's state", async (t) => {
	const { env, database, call, insert, owner, member, state } = await fixture(t);
	insert({ mailbox_id: "mbx-team" });
	const memberQuiet = await state(member);
	const old = await state(owner);
	insert({ mailbox_id: "mbx-own" });
	const recent = await state(owner);
	const before = database.db.prepare("SELECT count(*) AS n FROM mail_changes").get().n;
	assert.equal(await lib.pruneMailChanges(env, new Date()), 0, "nothing younger than 30 days goes");
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM mail_changes").get().n, before);
	const deleted = await lib.pruneMailChanges(env, new Date(Date.now() + 31 * DAY));
	assert.ok(deleted >= 2);
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM mail_changes").get().n, 0);
	assert.equal((await call(owner, "Email/changes", { sinceState: old })).error.type, "cannotCalculateChanges");
	const fromRecent = await call(owner, "Email/changes", { sinceState: recent });
	assert.deepEqual([fromRecent.created, fromRecent.updated, fromRecent.destroyed], [[], [], []]);
	// Nothing of the member's changed after its state: the same state, still good.
	assert.equal(await state(member), memberQuiet);
	assert.equal((await call(member, "Email/changes", { sinceState: memberQuiet })).hasMoreChanges, false);
	assert.equal(await state(owner), recent);
	assert.equal(await lib.pruneMailChanges(env, new Date(Date.now() + 31 * DAY)), 0);
});

test("pruning that commits while a page is read ends the state instead of skipping rows", async (t) => {
	const { database, call, insert, owner, state } = await fixture(t);
	const start = await state(owner);
	insert({ mailbox_id: "mbx-own" });
	insert({ mailbox_id: "mbx-own" });
	const prepare = database.prepare.bind(database);
	t.after(() => (database.prepare = prepare));
	for (const method of ["Email/changes", "Thread/changes", "Mailbox/changes"]) {
		// The last check of a /changes call runs after its reads: raise a floor right before it, as a daily run that
		// commits between the statements would.
		database.prepare = (query) => {
			if (/max\(f\.seq\)/.test(query))
				database.db.exec("INSERT INTO mail_change_floors (mailbox_id, seq) VALUES ('mbx-own', 1000000)");
			return prepare(query);
		};
		const answer = await call(owner, method, { sinceState: start });
		database.prepare = prepare;
		database.db.exec("DELETE FROM mail_change_floors");
		assert.equal(answer.error?.type, "cannotCalculateChanges", method);
		assert.equal((await call(owner, method, { sinceState: start })).error, undefined, method);
	}
});

test("a state from another epoch or ahead of the log cannot be continued, and a restore gives a new epoch", async (t) => {
	const { database, call, insert, owner, state, parse, sign } = await fixture(t);
	insert();
	const now = await state(owner);
	const parsed = parse(now);
	assert.equal(
		(await call(owner, "Email/changes", { sinceState: await sign({ ...parsed, epoch: "0".repeat(16) }) })).error.type,
		"cannotCalculateChanges",
	);
	assert.equal(
		(await call(owner, "Email/changes", { sinceState: await sign({ ...parsed, seq: parsed.seq + 1000 }) })).error.type,
		"cannotCalculateChanges",
	);

	const document = await lib.exportDatabaseRecords(database);
	const tables = Object.keys(JSON.parse(new TextDecoder().decode(document)).tables ?? {});
	for (const table of ["mail_changes", "mail_change_state", "mail_change_floors"])
		assert.ok(!tables.includes(table), table);
	await lib.restoreDatabaseRecords(database, document);
	assert.equal((await call(owner, "Email/changes", { sinceState: now })).error.type, "cannotCalculateChanges");
	assert.notEqual(parse(await state(owner)).epoch, parsed.epoch);
	// The rows the restore wrote, and every older one, belong to states no client can use any more.
	for (const table of ["mail_changes", "mail_change_floors"])
		assert.equal(database.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, table);
	const fresh = await state(owner);
	const id = insert();
	assert.deepEqual((await call(owner, "Email/changes", { sinceState: fresh })).created, [id]);
});

test("before migration 0120 the states are revision digests and every /changes call answers cannotCalculateChanges", async (t) => {
	const { database, call, owner, state, parse } = await fixture(t);
	database.db.exec("DROP TABLE mail_change_state");
	const legacy = await state(owner);
	assert.equal(parse(legacy), null);
	assert.ok(legacy.startsWith("["));
	for (const method of ["Email/changes", "Thread/changes", "Mailbox/changes"])
		assert.equal((await call(owner, method, { sinceState: legacy })).error.type, "cannotCalculateChanges", method);
});

test("Identity/changes: an unchanged list answers no changes, a changed one cannotCalculateChanges", async (t) => {
	const { call, run, owner } = await fixture(t);
	const got = await call(owner, "Identity/get", {});
	assert.match(got.state, /^i-[0-9a-f]{16}$/);
	const same = await call(owner, "Identity/changes", { sinceState: got.state });
	assert.deepEqual(
		[same.oldState, same.newState, same.created, same.updated, same.destroyed, same.hasMoreChanges],
		[got.state, got.state, [], [], [], false],
	);
	assert.equal((await call(owner, "Identity/set", {})).oldState, got.state);
	run(
		"INSERT INTO mailbox_aliases (id, mailbox_id, domain_id, local_part, created_at) VALUES ('alias-1', 'mbx-own', 'domain-1', 'hello', 1)",
	);
	const changed = await call(owner, "Identity/changes", { sinceState: got.state });
	assert.equal(changed.error.type, "cannotCalculateChanges");
	assert.notEqual((await call(owner, "Identity/get", {})).state, got.state);
	assert.equal((await call(owner, "Identity/changes", {})).error.type, "invalidArguments");
});

test("many mailboxes stay within D1's bound parameter limit", async (t) => {
	const { database, call, insert, run, owner, state } = await fixture(t);
	for (let index = 0; index < 150; index++)
		run(
			`INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, use_all_domains, created_at) VALUES ('mbx-x${index}', 'owner', 'domain-1', 'x${index}', 'personal', 0, 1)`,
		);
	const start = await state(owner);
	for (let index = 0; index < 150; index++) insert({ mailbox_id: `mbx-x${index}`, thread_id: `thr-${index}` });
	const stats = limitBoundParameters(database);
	for (const method of ["Email/changes", "Thread/changes", "Mailbox/changes"]) {
		const result = await call(owner, method, { sinceState: start, maxChanges: 2000 });
		assert.ok(!result.error, `${method}: ${JSON.stringify(result.error)}`);
	}
	assert.ok(stats.maxBound <= 100, `${stats.maxBound} bound`);
});

test("the head and window reads use the log's index, never a scan of the table", async (t) => {
	const { database, call, insert, owner, state } = await fixture(t);
	// A conversation with a message before the state, so Thread/changes also looks up where members were.
	insert({ thread_id: "thr-p" });
	const start = await state(owner);
	insert({ thread_id: "thr-p" });
	const plans = [];
	const prepare = database.prepare.bind(database);
	database.prepare = (sql) => {
		if (/FROM mail_changes/.test(sql) && !/^\s*(INSERT|DELETE|UPDATE)/i.test(sql))
			plans.push(
				database.db
					.prepare(`EXPLAIN QUERY PLAN ${sql}`)
					.all(...Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => null))
					.map((row) => row.detail),
			);
		return prepare(sql);
	};
	await call(owner, "Email/changes", { sinceState: start });
	await call(owner, "Thread/changes", { sinceState: start });
	await call(owner, "Mailbox/changes", { sinceState: start });
	assert.ok(plans.length >= 6, `${plans.length} reads`);
	for (const plan of plans) {
		assert.ok(!plan.some((detail) => /^SCAN (mail_changes|[cfnp])\b/.test(detail)), plan.join(" | "));
		assert.ok(
			plan.some((detail) => /INDEX mail_changes_/.test(detail)),
			plan.join(" | "),
		);
	}
});

/**
 * Every `messages` column is either one an Email object (with urn:kite:app's properties, migration 0121) is built from,
 * which the trigger logs, or named here.
 */
const NOT_IN_EMAIL_OBJECTS = new Set([
	"spam_score",
	"spam_verdict",
	"spam_analyzed_at",
	"spam_analysis_error",
	"trashed_at",
	"external_account_id",
]);

test("triggers: every write path logs exactly what changes an Email, a Mailbox or its sharing", async (t) => {
	const { database, insert, run } = await fixture(t);
	const rows = () =>
		database.db
			.prepare("SELECT mailbox_id, type, object_id, thread_id, change, private_to FROM mail_changes ORDER BY seq")
			.all();
	const take = () => {
		const list = rows();
		database.db.exec("DELETE FROM mail_changes");
		return list.map(
			(row) =>
				`${row.mailbox_id} ${row.type} ${row.object_id} ${row.thread_id ?? "-"} ${row.change}${row.private_to ? ` @${row.private_to}` : ""}`,
		);
	};
	take();

	// Every column a message has is decided on.
	const trigger = database.db
		.prepare("SELECT sql FROM sqlite_master WHERE name = 'mail_changes_messages_au'")
		.get().sql;
	const logged = new Set(
		[
			...trigger.slice(trigger.indexOf(" UPDATE OF "), trigger.indexOf(" ON `messages`")).matchAll(/`([a-z_0-9]+)`/g),
		].map((match) => match[1]),
	);
	// The WHEN guard compares exactly the columns the trigger fires on.
	const guarded = trigger.slice(trigger.indexOf(" ON `messages`"), trigger.indexOf(" BEGIN"));
	assert.deepEqual(
		new Set([...guarded.matchAll(/OLD\.`([a-z_0-9]+)` IS NOT NEW\.`\1`/g)].map((match) => match[1])),
		logged,
	);
	const columns = database.db
		.prepare("SELECT name FROM pragma_table_info('messages')")
		.all()
		.map((row) => row.name);
	for (const column of columns)
		assert.ok(
			logged.has(column) !== NOT_IN_EMAIL_OBJECTS.has(column),
			`messages.${column}: in the update trigger or NOT_IN_EMAIL_OBJECTS, not both`,
		);

	const id = insert({ id: "m-1", thread_id: "thr-1" });
	assert.deepEqual(take(), ["mbx-own email m-1 thr-1 created"]);
	// Writing a value that is already there changes nothing a client sees (opening mail that is already read).
	for (const column of columns.filter((name) => logged.has(name))) {
		run(`UPDATE messages SET ${column} = ${column} WHERE id = ?`, id);
		assert.deepEqual(take(), [], column);
	}
	for (const [column, value] of [
		["read", 1],
		["starred", 1],
		["subject", "Changed"],
		["html_body", "<p>Changed</p>"],
		["body_size", 12],
		["snoozed_until", 99],
		["spam_signals", "[]"],
	]) {
		run(`UPDATE messages SET ${column} = ? WHERE id = ?`, value, id);
		assert.deepEqual(take(), ["mbx-own email m-1 thr-1 updated"], column);
	}
	for (const column of NOT_IN_EMAIL_OBJECTS) {
		run(`UPDATE messages SET ${column} = ${column} WHERE id = ?`, id);
		assert.deepEqual(take(), [], column);
	}
	run("UPDATE messages SET status = 'trash' WHERE id = ?", id);
	assert.deepEqual(take(), ["mbx-own email m-1 thr-1 updated"], "the trashed_at trigger adds no second row");
	run("UPDATE messages SET thread_id = 'thr-2' WHERE id = ?", id);
	assert.deepEqual(take(), ["mbx-own email m-1 thr-1 destroyed", "mbx-own email m-1 thr-2 created"]);
	run("UPDATE messages SET mailbox_id = 'mbx-team' WHERE id = ?", id);
	assert.deepEqual(take(), ["mbx-own email m-1 thr-2 destroyed", "mbx-team email m-1 thr-2 created"]);
	run(
		"INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, created_at) VALUES ('att-1', 'm-1', 'a.pdf', 'application/pdf', 3, 'k', 1)",
	);
	assert.deepEqual(take(), ["mbx-team email m-1 thr-2 updated"]);
	run("UPDATE message_attachments SET r2_key = 'moved' WHERE id = 'att-1'");
	assert.deepEqual(take(), [], "moving an attachment's bytes changes nothing a client sees");
	run("DELETE FROM message_attachments WHERE id = 'att-1'");
	assert.deepEqual(take(), ["mbx-team email m-1 thr-2 updated"]);
	insert({ id: "m-2", status: "draft", user_id: "member", mailbox_id: "mbx-team", direction: "outbound" });
	run(
		"INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, created_at) VALUES ('att-2', 'm-2', 'a.pdf', 'application/pdf', 3, 'k', 1)",
	);
	run("UPDATE messages SET status = 'queued' WHERE id = 'm-2'");
	assert.deepEqual(take(), [
		"mbx-team email m-2 m-2 created @member",
		"mbx-team email m-2 m-2 updated @member",
		"mbx-team email m-2 m-2 destroyed @member",
		"mbx-team email m-2 m-2 created",
	]);
	run("DELETE FROM messages WHERE id = 'm-2'");
	assert.deepEqual(take(), ["mbx-team email m-2 m-2 destroyed"], "the cascade to its attachments logs nothing more");
	insert({ id: "m-3", mailbox_id: null });
	assert.deepEqual(take(), []);
	// Screener mail is logged under its mailbox's held key, which only urn:kite:app reads; approving moves it out.
	insert({ id: "m-4", status: "screening", thread_id: "thr-4" });
	run("UPDATE messages SET subject = 'Held' WHERE id = 'm-4'");
	run(
		"INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, created_at) VALUES ('att-4', 'm-4', 'a.pdf', 'application/pdf', 3, 'k', 1)",
	);
	assert.deepEqual(take(), [
		"mbx-own~held email m-4 thr-4 created",
		"mbx-own~held email m-4 thr-4 updated",
		"mbx-own~held email m-4 thr-4 updated",
	]);
	run("UPDATE messages SET status = 'received' WHERE id = 'm-4'");
	assert.deepEqual(take(), ["mbx-own~held email m-4 thr-4 destroyed", "mbx-own email m-4 thr-4 created"]);
	run("UPDATE messages SET status = 'screening' WHERE id = 'm-4'");
	assert.deepEqual(take(), ["mbx-own email m-4 thr-4 destroyed", "mbx-own~held email m-4 thr-4 created"]);
	run("DELETE FROM messages WHERE id = 'm-4'");
	assert.deepEqual(take(), ["mbx-own~held email m-4 thr-4 destroyed"]);

	run("INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES ('fld-1', 'owner', 'mbx-own', 'F', 1)");
	run("UPDATE folders SET name = 'G' WHERE id = 'fld-1'");
	run("UPDATE folders SET mailbox_id = 'mbx-team' WHERE id = 'fld-1'");
	run("DELETE FROM folders WHERE id = 'fld-1'");
	assert.deepEqual(take(), [
		"mbx-own folder fld-1 - created",
		"mbx-own folder fld-1 - updated",
		"mbx-own folder fld-1 - destroyed",
		"mbx-team folder fld-1 - created",
		"mbx-team folder fld-1 - destroyed",
	]);
	run(
		"INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, use_all_domains, created_at) VALUES ('mbx-9', 'owner', 'domain-1', 'nine', 'shared', 0, 1)",
	);
	run("UPDATE mailboxes SET display_name = 'Nine' WHERE id = 'mbx-9'");
	run(
		"INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES ('acc-9', 'mbx-9', 'member', 'read_only', 1)",
	);
	run("UPDATE mailbox_access SET permission = 'full_access' WHERE id = 'acc-9'");
	run("UPDATE mailbox_access SET user_id = 'owner' WHERE id = 'acc-9'");
	run("DELETE FROM mailbox_access WHERE id = 'acc-9'");
	run("DELETE FROM mailboxes WHERE id = 'mbx-9'");
	assert.deepEqual(take(), [
		"mbx-9 mailbox mbx-9 - created",
		"mbx-9 mailbox mbx-9 - updated",
		"mbx-9 access member - created",
		"mbx-9 access member - updated",
		"mbx-9 access member - destroyed",
		"mbx-9 access owner - created",
		"mbx-9 access owner - destroyed",
		"mbx-9 mailbox mbx-9 - destroyed",
	]);
});

/** Runs `effect` once, right before the first statement whose SQL matches `pattern` is run. */
function before(database, pattern, effect) {
	const prepare = database.prepare.bind(database);
	let done = false;
	database.prepare = (sql) => {
		if (!done && pattern.test(sql)) {
			done = true;
			effect();
		}
		return prepare(sql);
	};
	return () => {
		database.prepare = prepare;
		return done;
	};
}

/** Runs `effect` once, right after the first statement whose SQL matches `pattern` has read its rows. */
function after(database, pattern, effect) {
	const prepare = database.prepare.bind(database);
	let done = false;
	const wrap = (statement) =>
		new Proxy(statement, {
			get(target, key) {
				const value = target[key];
				if (typeof value !== "function") return value;
				if (key === "bind") return (...args) => wrap(value.apply(target, args));
				if (!["all", "raw", "first", "run"].includes(key)) return value.bind(target);
				return async (...args) => {
					const result = await value.apply(target, args);
					if (!done) {
						done = true;
						effect();
					}
					return result;
				};
			},
		});
	database.prepare = (sql) => (pattern.test(sql) ? wrap(prepare(sql)) : prepare(sql));
	return () => {
		database.prepare = prepare;
		return done;
	};
}

/** One JMAP request of several method calls, answered as `{ [callId]: result }`. */
async function request(ctx, calls) {
	const response = await lib.processRequest(ctx, {
		using: USING,
		methodCalls: calls.map(([name, args], index) => [name, { accountId: ctx.accountId, ...args }, `c${index}`]),
	});
	return Object.fromEntries(response.methodResponses.map(([, result, callId]) => [callId, result]));
}

test("getters answer the state read before their data, one per request: mail landing between two is reported", async (t) => {
	const { database, call, insert, owner } = await fixture(t);
	insert({ id: "m-old" });
	// Mail arrives right after Email/query has read its ids.
	const restore = after(database, /^select .*from "messages".* order by .*limit/is, () => insert({ id: "m-new" }));
	const answer = await request(owner, [
		["Email/query", { filter: { inMailbox: "mbx-own~inbox" } }],
		["Email/get", { "#ids": { resultOf: "c0", name: "Email/query", path: "/ids" }, properties: ["id"] }],
	]);
	assert.equal(restore(), true, "the query read its ids");
	assert.deepEqual(answer.c0.ids, ["m-old"]);
	assert.equal(answer.c1.state, answer.c0.queryState, "Email/get answers the state Email/query read first");
	assert.deepEqual(
		(await call(owner, "Email/changes", { sinceState: answer.c1.state })).created,
		["m-new"],
		"the mail the ids missed comes from /changes",
	);
	// Without a change in between, the state is simply the current one.
	const again = await request(owner, [
		["Email/query", {}],
		["Email/get", { ids: [] }],
		["Mailbox/get", { ids: [] }],
	]);
	assert.equal(again.c1.state, again.c0.queryState);
	assert.equal(again.c2.state, again.c0.queryState);
	assert.deepEqual((await call(owner, "Email/changes", { sinceState: again.c1.state })).created, []);
});

test("a set method's newState covers its own writes only, never a delivery landing among them", async (t) => {
	const { database, call, insert, run, owner, state } = await fixture(t);
	const mine = insert({ id: "m-mine" });
	const start = await state(owner);

	// Nothing else happens: newState is past the write, and it chains as the next ifInState.
	const set = await call(owner, "Email/set", { ifInState: start, update: { [mine]: { "keywords/$seen": true } } });
	assert.deepEqual(Object.keys(set.updated), [mine]);
	assert.equal(set.oldState, start);
	assert.equal(set.newState, await state(owner));
	const chained = await call(owner, "Email/set", {
		ifInState: set.newState,
		update: { [mine]: { "keywords/$flagged": true } },
	});
	assert.deepEqual(Object.keys(chained.updated), [mine]);

	// Mail is delivered between the method's state and its write: newState stops before it.
	const restore = before(database, /^update "messages"/i, () => insert({ id: "m-delivered" }));
	const raced = await call(owner, "Email/set", { update: { [mine]: { "keywords/$seen": false } } });
	assert.equal(restore(), true);
	assert.equal(raced.newState, raced.oldState, "the delivery came before the write, so newState stays put");
	const changes = await call(owner, "Email/changes", { sinceState: raced.newState });
	assert.deepEqual(sorted([...changes.created, ...changes.updated]), ["m-delivered", mine]);

	// Mailbox/set: a folder removed with its mail counts its moved mail as its own.
	const created = await call(owner, "Mailbox/set", { create: { f: { parentId: "mbx-own", name: "Receipts" } } });
	const folder = created.created.f.id;
	assert.equal(created.newState, await state(owner));
	const filed = await call(owner, "Email/set", { update: { [mine]: { mailboxIds: { [folder]: true } } } });
	assert.deepEqual(Object.keys(filed.updated), [mine]);
	const removed = await call(owner, "Mailbox/set", { destroy: [folder], onDestroyRemoveEmails: true });
	assert.deepEqual(removed.destroyed, [folder]);
	assert.equal(removed.newState, await state(owner));
	const unfiled = before(database, /^delete from "folders"/i, () => insert({ id: "m-during-folder" }));
	const folder2 = (await call(owner, "Mailbox/set", { create: { f: { parentId: "mbx-own", name: "Later" } } })).created
		.f.id;
	const raced2 = await call(owner, "Mailbox/set", { destroy: [folder2] });
	assert.equal(unfiled(), true);
	assert.deepEqual(
		(await call(owner, "Email/changes", { sinceState: raced2.newState })).created,
		["m-during-folder"],
		"Mailbox/set stops before the delivery too",
	);

	// Another device changes one of the emails a folder removal moves, between its two writes: that change is not the
	// call's own, so the client still hears of it.
	const folder3 = (await call(owner, "Mailbox/set", { create: { f: { parentId: "mbx-own", name: "Moving" } } })).created
		.f.id;
	await call(owner, "Email/set", { update: { [mine]: { mailboxIds: { [folder3]: true } } } });
	const elsewhere = before(database, /^delete from "folders"/i, () =>
		run("UPDATE messages SET starred = 1 - starred WHERE id = ?", mine),
	);
	const raced3 = await call(owner, "Mailbox/set", { destroy: [folder3], onDestroyRemoveEmails: true });
	assert.equal(elsewhere(), true);
	assert.deepEqual(raced3.destroyed, [folder3]);
	assert.deepEqual(
		(await call(owner, "Email/changes", { sinceState: raced3.newState })).updated,
		[mine],
		"the flag changed elsewhere is reported",
	);
});

test("a set method's write stands when reading the log's end fails; it is only left for /changes to report", async (t) => {
	const { database, call, owner, state } = await fixture(t);
	const quiet = t.mock.method(console, "error", () => {});
	/** Fails the `nth` read of the log's end from now on, once. */
	const failRead = (nth) => {
		const prepare = database.prepare.bind(database);
		let seen = 0;
		database.prepare = (sql) => {
			if (/^SELECT coalesce\(max\(seq\), 0\) AS seq FROM mail_changes$/.test(sql) && ++seen === nth) {
				database.prepare = prepare;
				throw new Error("D1_ERROR: network connection lost");
			}
			return prepare(sql);
		};
		return () => {
			database.prepare = prepare;
			return seen >= nth;
		};
	};
	for (const nth of [1, 2]) {
		const start = await state(owner);
		const restore = failRead(nth);
		const created = await call(owner, "Mailbox/set", { create: { f: { parentId: "mbx-own", name: `Bills ${nth}` } } });
		assert.equal(restore(), true);
		assert.ok(
			created.created?.f,
			`the folder is created when read ${nth} fails: ${JSON.stringify(created.notCreated)}`,
		);
		assert.equal(created.newState, start, "its row is not claimed");
		const changes = await call(owner, "Mailbox/changes", { sinceState: created.newState });
		assert.ok(changes.created.includes(created.created.f.id), "so /changes reports it");
	}
	assert.equal(quiet.mock.callCount(), 2);
});

test("a state the server did not give out is refused, as is one from before access was given again", async (t) => {
	const { call, insert, run, owner, member, state, parse, sign } = await fixture(t);
	insert({ id: "m-early", mailbox_id: "mbx-team" });
	const issued = await state(member);
	const parts = parse(issued);
	const forged = `${parts.epoch}-0-${parts.fingerprint}`;
	for (const value of [forged, `${forged}-${"0".repeat(24)}`, issued.slice(0, -1) + (issued.endsWith("0") ? "1" : "0")])
		assert.equal(
			(await call(member, "Email/changes", { sinceState: value })).error?.type,
			"cannotCalculateChanges",
			value,
		);
	assert.equal((await call(member, "Email/changes", { sinceState: issued })).error, undefined);
	assert.deepEqual((await call(member, "Email/changes", { sinceState: await sign(parts) })).created, []);

	// The member loses the team mailbox, mail comes and goes while they cannot read it, then they get it back.
	run("DELETE FROM mailbox_access WHERE id = 'acc-1'");
	const secret = insert({ id: "m-secret", mailbox_id: "mbx-team" });
	run("DELETE FROM messages WHERE id = ?", secret);
	run(
		"INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES ('acc-2', 'mbx-team', 'member', 'full_access', 2)",
	);
	for (const method of ["Email/changes", "Thread/changes", "Mailbox/changes"])
		assert.equal((await call(member, method, { sinceState: issued })).error?.type, "cannotCalculateChanges", method);
	const now = await state(member);
	insert({ id: "m-after", mailbox_id: "mbx-team" });
	assert.deepEqual((await call(member, "Email/changes", { sinceState: now })).created, ["m-after"]);

	// A server secret signs instead of the log's own, so states signed either way are not interchangeable.
	const keyed = { ...member, env: { ...member.env, APP_ENCRYPTION_KEY: "a-test-key-only" } };
	const keyedState = await state(keyed);
	assert.notEqual(keyedState, await state(member));
	assert.equal(parse(keyedState).seq, parse(await state(member)).seq);
	assert.equal((await call(keyed, "Email/changes", { sinceState: now })).error?.type, "cannotCalculateChanges");
	assert.equal((await call(keyed, "Email/changes", { sinceState: keyedState })).error, undefined);
	assert.equal(owner.accountId, "owner");
});

test("pruning runs within a time budget, not a row cap, so a backlog of any size goes", async (t) => {
	const { database, env } = await fixture(t);
	database.db.exec("DELETE FROM mail_changes");
	const insertRow = database.db.prepare(
		"INSERT INTO mail_changes (mailbox_id, type, object_id, thread_id, change, created_at) VALUES ('mbx-own', 'email', ?, ?, 'updated', 1)",
	);
	database.db.transaction(() => {
		for (let index = 0; index < 30_000; index++) insertRow.run(`m-${index}`, `m-${index}`);
	})();
	const later = new Date(Date.now() + 31 * DAY);
	assert.equal(await lib.pruneMailChanges(env, later, undefined, 0), 0, "no time, no batch");
	assert.equal(await lib.pruneMailChanges(env, later), 30_000);
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM mail_changes").get().n, 0);
	assert.ok(database.db.prepare("SELECT seq FROM mail_change_floors WHERE mailbox_id = 'mbx-own'").get().seq > 0);
});

test("Mailbox sortOrder follows the mailboxes' age, not the order a query happens to return them in", async (t) => {
	const { call, run, owner } = await fixture(t);
	run(
		"INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, use_all_domains, created_at) VALUES ('mbx-zz', 'owner', 'domain-1', 'zz', 'personal', 0, 0)",
	);
	const list = (await call(owner, "Mailbox/get", { ids: null, properties: ["sortOrder", "role", "parentId"] })).list;
	const order = (id) => list.find((item) => item.id === id).sortOrder;
	assert.ok(order("mbx-zz") < order("mbx-own"), "the oldest mailbox comes first, whatever its name, id or row");
	assert.ok(order("mbx-own") < order("mbx-team"));
});
