import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { bundleModules, root } from "./support/modules-bundle.mjs";

/**
 * urn:kite:app's mail (B5 of the macOS plan, migration 0121): the Email properties kite:authWarning,
 * kite:attachmentRisk, kite:snoozedUntil and kite:noteCount, Mailbox kite:color and the kite:screening filter, through
 * the real JMAP processor and triggers on a migrated SQLite database, with what each changes in the mail change log.
 */
const lib = await bundleModules(
	"kite-jmap-kite-app-",
	[
		["SqliteDatabase", "server/runtime/sqlite-database.ts"],
		["applyMigrations", "server/runtime/migrate.ts"],
		["getDb", "src/db/index.ts"],
		["processRequest, sessionState", "src/lib/jmap/processor.ts"],
		["buildSession", "src/lib/jmap/session.ts"],
		["findSpoofedSenderContact", "src/lib/contacts/spoofed-sender.ts"],
		["pruneMailChanges", "src/lib/maintenance/pruning.ts"],
		["appModulesSurface, KITE_APP_CAPABILITY", "src/lib/jmap/module-utils.ts"],
	],
	// The processor reaches many gated utility files this test never calls; tests/jmap-kite-utils.test.mjs covers
	// the gated kite-utils.ts.
	{ sourcemap: false },
);

for (const level of ["info", "warn", "error"]) console[level] = () => {};

const DAY = 86_400_000;
const CORE = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];
const KITE = [...CORE, lib.KITE_APP_CAPABILITY];
const MAIL = ["mail:read", "mail:organize", "mail:send"];
const signals = (...ids) => JSON.stringify(ids.map((id) => ({ id, score: 1, reason: id })));

/**
 * `owner` (admin) owns `mbx-own` and the shared `mbx-team`, which `member` reads with full access and `viewer` read
 * only; `member` owns `mbx-member`. `app(user)` is an app token (its session offers urn:kite:app), `key(user)` an API
 * key (it does not).
 */
async function fixture(t) {
	const database = new lib.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await lib.applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES
			('owner', 'owner@example.com', 'hash', 'Owner', 'admin', 1, 1),
			('member', 'member@example.com', 'hash', 'Member', 'user', 0, 1),
			('viewer', 'viewer@example.com', 'hash', 'Viewer', 'user', 0, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('domain-1', 'owner', 'example.com', 'zone-1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, use_all_domains, created_at) VALUES
			('mbx-own', 'owner', 'domain-1', 'owner', 'personal', 0, 1),
			('mbx-team', 'owner', 'domain-1', 'team', 'shared', 0, 2),
			('mbx-member', 'member', 'domain-1', 'member', 'personal', 0, 3);
		INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES
			('acc-1', 'mbx-team', 'member', 'full_access', 1),
			('acc-2', 'mbx-team', 'viewer', 'read_only', 1);
	`);
	const env = { DB: database };
	const base = (userId) => {
		const email = `${userId}@example.com`;
		const role = userId === "owner" ? "admin" : "user";
		return {
			env,
			db: lib.getDb(env),
			auth: { userId, email, scopes: ["jmap"], mailboxIds: null, user: { id: userId, email, role, disabled: false } },
			accountId: userId,
			origin: "https://kite.test",
			createdIds: {},
		};
	};
	const key = (userId) => base(userId);
	const app = (userId, scopes = MAIL) => {
		const ctx = base(userId);
		return {
			...ctx,
			auth: { ...ctx.auth, scopes: [], app: { keyId: `grant-${userId}`, scopes } },
			modules: lib.appModulesSurface([], scopes),
		};
	};
	const call = async (ctx, name, args = {}, using = ctx.auth.app ? KITE : CORE) => {
		const response = await lib.processRequest(ctx, {
			using,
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
	const state = async (ctx, using) => (await call(ctx, "Email/get", { ids: [] }, using)).state;
	const get = async (ctx, ids, properties, using) => {
		const result = await call(ctx, "Email/get", { ids, properties }, using);
		return Object.fromEntries(result.list.map((email) => [email.id, email]));
	};
	const changes = async (ctx, since, method = "Email/changes", using) => {
		const result = await call(ctx, method, { sinceState: since }, using);
		return result.error ? result : { ...result, all: [...result.created, ...result.updated, ...result.destroyed] };
	};
	return { database, env, key, app, call, insert, run, state, get, changes };
}

const sorted = (list) => [...list].sort();

test("a request gets urn:kite:app's mail only when it names the capability and its session offers it", async (t) => {
	const { app, key, call, insert, get, run, database } = await fixture(t);
	const id = insert({ spam_signals: signals("dmarc_failed"), snoozed_until: 2_000_000_000 });
	run(
		"INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, created_at) VALUES ('held', 'owner', 'mbx-own', 'inbound', 'x@y.test', 'owner@example.com', 'screening', 5)",
	);
	const asked = ["id", "kite:authWarning", "kite:snoozedUntil", "kite:noteCount", "kite:attachmentRisk"];

	const named = await get(app("owner"), [id, "held"], asked);
	assert.deepEqual(Object.keys(named[id]), asked);
	assert.equal(named[id]["kite:snoozedUntil"], new Date(2_000_000_000_000).toISOString());
	assert.ok(named.held, "held mail is readable with the capability");
	// An app request without it, and an API key (whose session never offers it, so `using` cannot turn it on).
	for (const [ctx, using] of [
		[app("owner"), ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"]],
		[key("owner"), KITE],
	]) {
		const plain = await get(ctx, [id, "held"], asked, using);
		assert.deepEqual(Object.keys(plain[id]), ["id"]);
		assert.equal(plain.held, undefined, "held mail stays out");
		assert.equal(
			(await call(ctx, "Email/query", { filter: { "kite:screening": true } }, using)).error?.type,
			"unsupportedFilter",
		);
		const mailboxes = await call(ctx, "Mailbox/get", { ids: null, properties: ["id", "kite:color"] }, using);
		assert.ok(mailboxes.list.every((mailbox) => !("kite:color" in mailbox)));
		const set = await call(ctx, "Email/set", { update: { [id]: { "kite:snoozedUntil": null } } }, using);
		assert.deepEqual(set.notUpdated[id]?.properties, ["kite:snoozedUntil"], "refused as any unknown property is");
	}
	assert.equal(
		database.db.prepare("SELECT snoozed_until AS until FROM messages WHERE id = ?").get(id).until,
		2_000_000_000,
		"Email/set without the capability leaves the snooze alone",
	);
	// The default property list stays RFC 8621's.
	const full = (await call(app("owner"), "Email/get", { ids: [id] })).list[0];
	assert.ok(!Object.keys(full).some((name) => name.startsWith("kite:")));
});

test("an app token's session state equals every response's sessionState, with or without urn:kite:app", async (t) => {
	const { app, insert, run } = await fixture(t);
	insert();
	// Held mail moves only the states of requests that name the capability, which the session must not follow.
	run(
		"INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, created_at) VALUES ('held', 'owner', 'mbx-own', 'inbound', 'x@y.test', 'owner@example.com', 'screening', 5)",
	);
	const session = lib.buildSession(app("owner"), await lib.sessionState(app("owner"))).state;
	for (const using of [KITE, CORE]) {
		const ctx = app("owner");
		const response = await lib.processRequest(ctx, {
			using,
			methodCalls: [["Email/get", { accountId: "owner", ids: [] }, "c"]],
		});
		assert.equal(response.sessionState, session, `sessionState with ${using.length} capabilities`);
		const getState = response.methodResponses[0][1].state;
		if (using === KITE) assert.notEqual(getState, session, "the capability's own Email state includes held mail");
		else assert.equal(getState, session);
	}
});

test("kite:snoozedUntil: set and cleared with mail:organize and full access, validated, and logged", async (t) => {
	const { app, call, insert, get, changes, database } = await fixture(t);
	const inbox = insert({ mailbox_id: "mbx-team" });
	const archived = insert({ mailbox_id: "mbx-team", status: "archived", snoozed_until: 2_000_000_000 });
	const sent = insert({ mailbox_id: "mbx-team", direction: "outbound", status: "sent" });
	const member = app("member");
	const until = new Date(Date.now() + DAY);
	until.setUTCMilliseconds(0);

	const start = (await call(member, "Email/get", { ids: [] })).state;
	const set = await call(member, "Email/set", {
		ifInState: start,
		update: { [inbox]: { "kite:snoozedUntil": until.toISOString(), "keywords/$seen": true } },
	});
	assert.deepEqual(Object.keys(set.updated), [inbox]);
	assert.equal((await get(member, [inbox], ["kite:snoozedUntil"]))[inbox]["kite:snoozedUntil"], until.toISOString());
	assert.equal(set.newState, (await call(member, "Email/get", { ids: [] })).state, "newState is past its own write");
	const logged = await changes(member, start);
	assert.deepEqual(logged.updated, [inbox]);

	// Waking works wherever received mail is; snoozing needs the Inbox, a future time and a UTCDate.
	const woken = await call(member, "Email/set", { update: { [archived]: { "kite:snoozedUntil": null } } });
	assert.deepEqual(Object.keys(woken.updated), [archived]);
	assert.equal(
		database.db.prepare("SELECT snoozed_until FROM messages WHERE id = ?").get(archived).snoozed_until,
		null,
	);
	const refused = await call(member, "Email/set", {
		update: {
			[archived]: { "kite:snoozedUntil": until.toISOString() },
			[inbox]: { "kite:snoozedUntil": "2020-01-01T00:00:00Z" },
			[sent]: { "kite:snoozedUntil": null },
		},
	});
	assert.deepEqual(Object.keys(refused.updated), []);
	for (const id of [archived, inbox, sent]) {
		assert.equal(refused.notUpdated[id].type, "invalidProperties", id);
		assert.deepEqual(refused.notUpdated[id].properties, ["kite:snoozedUntil"]);
	}
	const bad = await call(member, "Email/set", { update: { [inbox]: { "kite:snoozedUntil": "next week" } } });
	assert.equal(bad.notUpdated[inbox].type, "invalidProperties");
	assert.equal((await get(member, [inbox], ["kite:snoozedUntil"]))[inbox]["kite:snoozedUntil"], until.toISOString());
	// A snooze is judged where the patch leaves the email: out of the Inbox it is refused whole, into it it is allowed.
	const other = insert({ mailbox_id: "mbx-team" });
	const away = await call(member, "Email/set", {
		update: { [other]: { mailboxIds: { "mbx-team~archive": true }, "kite:snoozedUntil": until.toISOString() } },
	});
	assert.deepEqual(away.notUpdated[other]?.properties, ["kite:snoozedUntil"]);
	assert.deepEqual(database.db.prepare("SELECT status, snoozed_until FROM messages WHERE id = ?").get(other), {
		status: "received",
		snoozed_until: null,
	});
	const back = await call(member, "Email/set", {
		update: { [archived]: { mailboxIds: { "mbx-team~inbox": true }, "kite:snoozedUntil": until.toISOString() } },
	});
	assert.deepEqual(Object.keys(back.updated), [archived]);
	assert.deepEqual(database.db.prepare("SELECT status, snoozed_until FROM messages WHERE id = ?").get(archived), {
		status: "received",
		snoozed_until: Math.floor(until.getTime() / 1000),
	});
	// A folder of the mailbox holds received mail too, which the web snoozes: so may a move into one with a snooze.
	database.db
		.prepare(
			"INSERT INTO folders (id, user_id, mailbox_id, name, created_at) VALUES ('fld-team', 'owner', 'mbx-team', 'Projects', 1)",
		)
		.run();
	const filed = await call(member, "Email/set", {
		update: { [other]: { mailboxIds: { "mbx-team~f~fld-team": true }, "kite:snoozedUntil": until.toISOString() } },
	});
	assert.deepEqual(Object.keys(filed.updated), [other]);
	assert.deepEqual(
		database.db.prepare("SELECT status, folder_id, snoozed_until FROM messages WHERE id = ?").get(other),
		{
			status: "received",
			folder_id: "fld-team",
			snoozed_until: Math.floor(until.getTime() / 1000),
		},
	);

	// Access: an app that may only read, and a read-only member of the mailbox, are refused.
	const reader = await call(app("member", ["mail:read"]), "Email/set", {
		update: { [inbox]: { "kite:snoozedUntil": null } },
	});
	assert.equal(reader.notUpdated[inbox].type, "forbidden");
	const viewer = await call(app("viewer"), "Email/set", { update: { [inbox]: { "kite:snoozedUntil": null } } });
	assert.equal(viewer.notUpdated[inbox].type, "forbidden");
	assert.equal(
		(await get(app("viewer"), [inbox], ["kite:snoozedUntil"]))[inbox]["kite:snoozedUntil"],
		until.toISOString(),
	);
	// Nobody else's mail: the owner's own mailbox is not the member's.
	const own = insert();
	assert.equal(
		(await call(member, "Email/set", { update: { [own]: { "kite:snoozedUntil": null } } })).notUpdated[own].type,
		"notFound",
	);
});

test("kite:authWarning: the stored sender signals and the display-name check, the contact's address for full access only", async (t) => {
	const { app, insert, get, run, changes, state } = await fixture(t);
	run(
		"INSERT INTO contacts (id, user_id, email, display_name, source, created_at) VALUES ('c-1', 'owner', 'maya@acme.test', 'Maya', 'manual', 1)",
	);
	const clean = insert({ mailbox_id: "mbx-team", spam_signals: signals("dmarc_passed", "spf_failed") });
	const failed = insert({ mailbox_id: "mbx-team", spam_signals: signals("dmarc_failed") });
	const spoofed = insert({ mailbox_id: "mbx-team", from_addr: "Maya <maya@evil.test>" });
	const unknown = insert({ mailbox_id: "mbx-team", from_addr: "Nobody <nobody@evil.test>" });
	const sent = insert({
		mailbox_id: "mbx-team",
		direction: "outbound",
		status: "sent",
		spam_signals: signals("dmarc_failed"),
	});
	const ids = [clean, failed, spoofed, unknown, sent];

	const member = await get(app("member"), ids, ["kite:authWarning"]);
	assert.equal(member[clean]["kite:authWarning"], null, "DMARC passed outweighs a failed SPF check");
	assert.deepEqual(member[failed]["kite:authWarning"], { concerns: ["dmarc_failed"], spoofedContact: null });
	assert.deepEqual(member[spoofed]["kite:authWarning"], {
		concerns: ["display_name_spoof"],
		spoofedContact: "maya@acme.test",
	});
	assert.equal(member[unknown]["kite:authWarning"], null);
	assert.equal(member[sent]["kite:authWarning"], null, "only received mail is checked");
	// A read-only member learns that a name matched, never the owner's contact.
	const viewer = await get(app("viewer"), [spoofed], ["kite:authWarning"]);
	assert.deepEqual(viewer[spoofed]["kite:authWarning"], { concerns: ["display_name_spoof"], spoofedContact: true });

	// The signals a recheck stores are logged.
	const start = await state(app("member"));
	run("UPDATE messages SET spam_signals = ? WHERE id = ?", signals("dmarc_failed"), clean);
	assert.deepEqual((await changes(app("member"), start)).updated, [clean]);
	assert.deepEqual((await get(app("member"), [clean], ["kite:authWarning"]))[clean]["kite:authWarning"].concerns, [
		"dmarc_failed",
	]);
});

test("kite:authWarning's display-name check names the web reader's contact and reads only indexed candidates", async (t) => {
	const { env, app, call, insert, database } = await fixture(t);
	const contact = database.db.prepare(
		"INSERT INTO contacts (id, user_id, email, display_name, source, created_at) VALUES (?, 'owner', ?, ?, ?, 1)",
	);
	database.db.transaction(() => {
		for (let i = 0; i < 3000; i++) {
			const n = String(i).padStart(4, "0");
			contact.run(`c-${n}`, `person${n}@contacts.test`, `Person ${n}`, i % 3 ? "manual" : "outbound");
		}
		// Two contacts share a name: the web names the lower id, and so must the app.
		contact.run("c-zz-maya", "maya.b@contacts.test", "Maya Lee", "manual");
		contact.run("c-aa-maya", "maya.a@contacts.test", "Maya Lee", "manual");
		contact.run("c-jose", "jose@contacts.test", "JOSÉ RUIZ", "manual");
		contact.run("c-tab", "tab@contacts.test", "Ada\tLovelace", "outbound");
		contact.run("c-boss", "boss@corp.test", "The Boss", "manual");
		// Two more share a name, and another sender uses the higher one's address as its name: reading both in one
		// request must not move that contact ahead for the sender using the name.
		contact.run("c-ab-boss", "a.boss@corp.test", "Big Boss", "manual");
		contact.run("c-zy-boss", "b.boss@corp.test", "Big Boss", "manual");
		contact.run("c-inbound", "seen@contacts.test", "Seen Once", "inbound");
	})();
	const senders = [
		"Maya Lee <evil@bad.test>",
		'"MAYA  LEE" <evil2@bad.test>',
		"José Ruiz <evil3@bad.test>",
		"Ada Lovelace <evil4@bad.test>",
		"Ｐｅｒｓｏｎ 0042 <evil5@bad.test>",
		"boss@corp.test <evil6@bad.test>",
		"Big Boss <evil8@bad.test>",
		"b.boss@corp.test <evil9@bad.test>",
		"Person 0042 <person0042@contacts.test>",
		"Seen Once <evil7@bad.test>",
		...Array.from({ length: 120 }, (_, i) => `Stranger ${i} <s${i}@bad.test>`),
	];
	const ids = Array.from({ length: 500 }, (_, i) => insert({ from_addr: senders[i % senders.length] }));

	const statements = [];
	const prepare = database.prepare.bind(database);
	database.prepare = (sql) => {
		const statement = prepare(sql);
		if (!/from\s+"?contacts"?\b/i.test(sql)) return statement;
		const bind = statement.bind.bind(statement);
		statement.bind = (...params) => {
			statements.push({ sql, params });
			return bind(...params);
		};
		return statement;
	};
	const answers = new Map();
	for (let start = 0; start < ids.length; start += 200) {
		const result = await call(app("owner"), "Email/get", {
			ids: ids.slice(start, start + 200),
			properties: ["from", "kite:authWarning"],
		});
		for (const email of result.list) answers.set(email.id, email["kite:authWarning"]?.spoofedContact ?? null);
	}
	database.prepare = prepare;

	// What each statement reads: no scan of the contacts, and only the candidates (D1 bills the rows a search reads).
	let read = 0;
	for (const { sql, params } of statements) {
		const plan = database.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
		assert.ok(!plan.some((step) => /SCAN contacts/.test(step.detail)), `${sql}\n${JSON.stringify(plan)}`);
		read += database.db.prepare(sql).all(...params).length;
	}
	assert.ok(statements.length <= 9, `${statements.length} contact statements for 500 messages`);
	assert.ok(read <= 30, `${read} contact rows read for 500 messages over 3,007 contacts`);

	const expected = {
		"Maya Lee <evil@bad.test>": "maya.a@contacts.test",
		'"MAYA  LEE" <evil2@bad.test>': "maya.a@contacts.test",
		"José Ruiz <evil3@bad.test>": "jose@contacts.test",
		"Ada Lovelace <evil4@bad.test>": "tab@contacts.test",
		"Ｐｅｒｓｏｎ 0042 <evil5@bad.test>": "person0042@contacts.test",
		"boss@corp.test <evil6@bad.test>": "boss@corp.test",
		"Big Boss <evil8@bad.test>": "a.boss@corp.test",
		"b.boss@corp.test <evil9@bad.test>": "b.boss@corp.test",
	};
	for (const [index, id] of ids.entries()) {
		const from = senders[index % senders.length];
		const web = await lib.findSpoofedSenderContact(env, "owner", from);
		assert.equal(answers.get(id), web, from);
		if (index < senders.length) assert.equal(web, expected[from] ?? null, from);
	}
});

/** The only searches the display-name check may plan on contacts (migrations 0121 and 0122). */
const PLANNED = [
	"SEARCH contacts USING INDEX contacts_trusted_name_key_idx (user_id=? AND <expr>=?)",
	"SEARCH contacts USING INDEX contacts_trusted_keyed_name_idx (user_id=? AND name_key=?)",
	"SEARCH contacts USING INDEX contacts_trusted_unkeyed_name_idx (user_id=?)",
	"SEARCH contacts USING INDEX contacts_trusted_email_idx (user_id=? AND <expr>=?)",
];

test("the display-name check keys irregular names once, then reads only the contacts that can match", async (t) => {
	const { env, app, call, insert, database } = await fixture(t);
	const contact = database.db.prepare(
		"INSERT INTO contacts (id, user_id, email, display_name, source, created_at) VALUES (?, 'owner', ?, ?, ?, 1)",
	);
	database.db.transaction(() => {
		// A large Arabic and Chinese address book: every name is beyond printable ASCII, so only code can normalise it.
		for (let i = 0; i < 3000; i++) {
			const n = String(i).padStart(4, "0");
			const name = i % 2 ? `李明${n}` : `محمد ${n}`;
			contact.run(`c-${n}`, `person${n}@contacts.test`, name, ["manual", "outbound", "inbound"][i % 3]);
		}
		contact.run("c-arabic", "ali@contacts.test", "محمد علي", "manual");
		contact.run("c-cjk", "wang@contacts.test", "王小明", "outbound");
		contact.run("c-race", "race@contacts.test", "竞赛", "manual");
		// An address stored as an older release or an import left it: the web compares lower(trim(email)).
		contact.run("c-addr", " Boss@Corp.Test ", "老板", "manual");
	})();
	const senders = [
		// Arabic presentation forms and full-width digits normalise (NFKC) to the stored names.
		"ﻣﺤﻤﺪ ﻋﻠﻲ <x1@bad.test>",
		"王小明 <x2@bad.test>",
		"李明００４３ <x3@bad.test>",
		"boss@corp.test <x4@bad.test>",
		"محمد 0044 <x5@bad.test>",
		"Stranger <x6@bad.test>",
		"王大明 <x7@bad.test>",
		"竞赛 <x8@bad.test>",
		"赛跑 <x9@bad.test>",
	];
	const ids = Array.from({ length: 200 }, (_, i) => insert({ from_addr: senders[i % senders.length] }));

	/** One Email/get of the page, with every contacts statement it ran and the rows those read. */
	const read = async () => {
		const reads = [];
		const prepare = database.prepare.bind(database);
		database.prepare = (sql) => {
			const statement = prepare(sql);
			if (!/from\s+"?contacts"?\b/i.test(sql)) return statement;
			const bind = statement.bind.bind(statement);
			statement.bind = (...params) => {
				const bound = bind(...params);
				const all = bound.all.bind(bound);
				bound.all = async (...args) => {
					const result = await all(...args);
					reads.push({ sql, params, rows: result.results.length });
					return result;
				};
				return bound;
			};
			return statement;
		};
		const result = await call(app("owner"), "Email/get", { ids, properties: ["from", "kite:authWarning"] });
		database.prepare = prepare;
		// Each contacts lookup searches exactly the index meant for it, keyed as shown. Every such index is partial on
		// exactly the rest of its lookup's WHERE, so the rows a search examines are the rows it returns: counting the
		// returned rows counts the examined ones.
		for (const { sql, params } of reads) {
			const plan = database.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
			const searches = plan.map((step) => step.detail).filter((detail) => /\bcontacts\b/.test(detail));
			assert.ok(searches.length > 0, sql);
			for (const search of searches) assert.ok(PLANNED.includes(search), `${search}\n${sql}`);
		}
		const answers = new Map(result.list.map((email) => [email.id, email["kite:authWarning"]?.spoofedContact ?? null]));
		return { rows: reads.reduce((sum, entry) => sum + entry.rows, 0), statements: reads.length, answers };
	};
	/** What the unkeyed arm's index holds for the owner: the rows that arm examines. */
	const unkeyedIndexed = () =>
		database.db
			.prepare(
				`SELECT count(*) AS n FROM contacts INDEXED BY contacts_trusted_unkeyed_name_idx WHERE user_id = 'owner'
					AND name_key IS NULL AND display_name IS NOT NULL AND source <> 'inbound' AND display_name GLOB '*[^ -~]*'`,
			)
			.get().n;
	/** Every answer is the web reader's. */
	const sameAsWeb = async (answers) => {
		for (const [index, id] of ids.entries()) {
			const from = senders[index % senders.length];
			assert.equal(answers.get(id), await lib.findSpoofedSenderContact(env, "owner", from), from);
		}
	};
	const unkeyed = () =>
		database.db
			.prepare(
				"SELECT count(*) AS n FROM contacts WHERE name_key IS NULL AND display_name GLOB '*[^ -~]*' AND source <> 'inbound'",
			)
			.get().n;

	// The first read after the update meets every irregular name unkeyed, reads them once and keys them.
	assert.equal(unkeyed(), 2004);
	assert.equal(unkeyedIndexed(), 2004);
	const first = await read();
	await sameAsWeb(first.answers);
	assert.equal(unkeyed(), 0);
	assert.equal(unkeyedIndexed(), 0, "the unkeyed arm now examines nothing");
	assert.equal(database.db.prepare("SELECT name_key FROM contacts WHERE id = 'c-arabic'").get().name_key, "محمد علي");

	// From then on a page reads only the contacts its senders can match, however large the address book.
	const second = await read();
	await sameAsWeb(second.answers);
	assert.ok(second.statements <= 2, `${second.statements} contact statements`);
	assert.ok(second.rows <= 8, `${second.rows} contact rows read for 200 messages over 3,004 contacts`);
	const byFrom = new Map(ids.map((id, index) => [senders[index % senders.length], second.answers.get(id)]));
	assert.equal(byFrom.get("ﻣﺤﻤﺪ ﻋﻠﻲ <x1@bad.test>"), "ali@contacts.test");
	assert.equal(byFrom.get("王小明 <x2@bad.test>"), "wang@contacts.test");
	assert.equal(byFrom.get("李明００４３ <x3@bad.test>"), "person0043@contacts.test");
	assert.equal(byFrom.get("boss@corp.test <x4@bad.test>"), "boss@corp.test", "the address as the web compares it");
	assert.equal(byFrom.get("محمد 0044 <x5@bad.test>"), null, "an address-book name from an inbound-only contact");
	assert.equal(byFrom.get("王大明 <x7@bad.test>"), null);

	// The same plans whatever statistics the planner has: full ones, and ones from before 0122 (an install whose last
	// ANALYZE or PRAGMA optimize ran before the update), with which SQLite would otherwise pick another index.
	database.db.exec("ANALYZE");
	const analyzed = await read();
	assert.ok(analyzed.rows <= 8, `${analyzed.rows} contact rows with full statistics`);
	database.db.exec(`DELETE FROM sqlite_stat1 WHERE idx IN ('contacts_trusted_keyed_name_idx',
		'contacts_trusted_unkeyed_name_idx', 'contacts_trusted_email_idx'); ANALYZE sqlite_schema;`);
	const stale = await read();
	assert.ok(stale.rows <= 8, `${stale.rows} contact rows with statistics from before 0122`);
	await sameAsWeb(stale.answers);

	// A rename clears the key (trigger), so the renamed contact is read once more and matches its new name only.
	database.db.prepare("UPDATE contacts SET display_name = '王大明' WHERE id = 'c-cjk'").run();
	assert.equal(database.db.prepare("SELECT name_key FROM contacts WHERE id = 'c-cjk'").get().name_key, null);
	// A rename while the check works out a key: the key of the old name is never stored for the new one.
	database.db.prepare("UPDATE contacts SET display_name = '竞赛 ' WHERE id = 'c-race'").run();
	const prepare = database.prepare.bind(database);
	let raced = false;
	database.prepare = (sql) => {
		if (!raced && /UPDATE contacts SET name_key/.test(sql)) {
			raced = true;
			database.db.prepare("UPDATE contacts SET display_name = '赛跑' WHERE id = 'c-race'").run();
			// Another writer (a release with another normalisation, say) stored a key meanwhile: the first key stays.
			database.db.prepare("UPDATE contacts SET name_key = 'stored meanwhile' WHERE id = 'c-cjk'").run();
		}
		return prepare(sql);
	};
	const third = await read();
	database.prepare = prepare;
	assert.equal(raced, true);
	assert.ok(third.rows <= 10, `${third.rows} contact rows read after two renames`);
	const keys = Object.fromEntries(
		database.db
			.prepare("SELECT id, name_key FROM contacts WHERE id IN ('c-cjk', 'c-race')")
			.all()
			.map((row) => [row.id, row.name_key]),
	);
	assert.deepEqual(keys, { "c-cjk": "stored meanwhile", "c-race": null });
	database.db.prepare("UPDATE contacts SET name_key = NULL WHERE id = 'c-cjk'").run();
	await sameAsWeb((await read()).answers);
	assert.equal(database.db.prepare("SELECT name_key FROM contacts WHERE id = 'c-cjk'").get().name_key, "王大明");
	assert.equal(database.db.prepare("SELECT name_key FROM contacts WHERE id = 'c-race'").get().name_key, "赛跑");
});

test("the stored name keys follow normalizeDisplayName; changing it needs a migration that clears them", async () => {
	const source = await readFile(join(root, "src/lib/agent/auto-read/facts-utils.ts"), "utf8");
	assert.ok(
		source.includes(
			'return (name ?? "").normalize("NFKC").replace(/["\'`]/g, "").replace(/\\s+/g, " ").trim().toLowerCase();',
		),
		"normalizeDisplayName changed: add a migration that sets contacts.name_key to NULL, then update this test",
	);
});

test("kite:attachmentRisk names the attachments to warn about, and an attachment arriving is logged", async (t) => {
	const { app, insert, get, run, changes, state } = await fixture(t);
	const id = insert();
	const ctx = app("owner");
	assert.equal((await get(ctx, [id], ["kite:attachmentRisk"]))[id]["kite:attachmentRisk"], null);
	const start = await state(ctx);
	run(
		"INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, created_at) VALUES ('att-1', ?, 'invoice.pdf.exe', 'application/octet-stream', 3, 'k', 1), ('att-2', ?, 'notes.txt', 'text/plain', 3, 'k2', 1)",
		id,
		id,
	);
	assert.deepEqual((await changes(ctx, start)).updated, [id]);
	const risk = (await get(ctx, [id], ["kite:attachmentRisk"]))[id]["kite:attachmentRisk"];
	assert.equal(risk.level, "danger");
	assert.deepEqual(
		risk.attachments.map((item) => item.blobId),
		["att~att-1"],
	);
});

test("kite:noteCount counts a conversation's notes, and adding, moving or removing one updates its emails", async (t) => {
	const { app, insert, get, run, changes, state } = await fixture(t);
	const first = insert({ id: "m-first", mailbox_id: "mbx-team", thread_id: "thr-1" });
	const reply = insert({ id: "m-reply", mailbox_id: "mbx-team", thread_id: "thr-1" });
	const other = insert({ id: "m-other", mailbox_id: "mbx-team" });
	const draft = insert({
		id: "m-draft",
		mailbox_id: "mbx-team",
		thread_id: "thr-1",
		status: "draft",
		direction: "outbound",
		user_id: "owner",
	});
	const note = (id, threadKey, mailboxId = "mbx-team") =>
		run(
			"INSERT INTO conversation_notes (id, mailbox_id, thread_key, body, author_user_id, created_at, updated_at) VALUES (?, ?, ?, 'Call back', 'owner', 1, 1)",
			id,
			mailboxId,
			threadKey,
		);
	const member = app("member");
	const counts = async () =>
		Object.fromEntries(
			Object.entries(await get(member, [first, reply, other], ["kite:noteCount"])).map(([id, email]) => [
				id,
				email["kite:noteCount"],
			]),
		);
	assert.deepEqual(await counts(), { [first]: 0, [reply]: 0, [other]: 0 });

	const start = await state(member);
	note("n-1", "thr-1");
	// Still keyed by an email of the thread (a send whose re-key never ran): it counts for the whole thread.
	note("n-2", reply);
	note("n-3", "thr-1", "mbx-own");
	assert.deepEqual(await counts(), { [first]: 2, [reply]: 2, [other]: 0 });
	const added = await changes(member, start);
	assert.deepEqual(sorted(added.updated), [first, reply], "the owner's draft in the thread is not the member's");
	assert.deepEqual(added.created, []);

	const edited = await state(member);
	run("UPDATE conversation_notes SET body = 'Changed' WHERE id = 'n-1'");
	assert.deepEqual((await changes(member, edited)).all, [], "editing the text changes no count");
	run("UPDATE conversation_notes SET thread_key = ? WHERE id = 'n-2'", other);
	assert.deepEqual(await counts(), { [first]: 1, [reply]: 1, [other]: 1 });
	assert.deepEqual(sorted((await changes(member, edited)).updated), sorted([first, reply, other]));
	const removed = await state(member);
	run("DELETE FROM conversation_notes WHERE id = 'n-1'");
	assert.deepEqual(sorted((await changes(member, removed)).updated), [first, reply]);
	assert.deepEqual((await get(app("owner"), [draft], ["kite:noteCount"]))[draft]["kite:noteCount"], 0);
});

test("kite:screening: held mail for a request naming urn:kite:app only, in its own log, left alone by everyone else", async (t) => {
	const { app, key, call, insert, run, get, state, changes } = await fixture(t);
	const kept = insert({ thread_id: "thr-held" });
	const ownerApp = app("owner");
	const plain = key("owner");
	const kiteStart = await state(ownerApp);
	const plainStart = await state(plain);
	assert.notEqual(kiteStart, plainStart, "the two read different logs, so their states never mix");
	assert.equal((await changes(ownerApp, plainStart)).error?.type, "cannotCalculateChanges");
	assert.equal((await changes(plain, kiteStart)).error?.type, "cannotCalculateChanges");

	const held = insert({ status: "screening", thread_id: "thr-held" });
	insert({ status: "screening", mailbox_id: "mbx-member", user_id: "member" });
	assert.equal(await state(plain), plainStart, "a client without the capability sees nothing move");
	assert.deepEqual((await changes(ownerApp, kiteStart)).created, [held]);
	assert.deepEqual((await changes(ownerApp, kiteStart, "Thread/changes")).updated, ["thr-held"]);

	const query = async (filter) => (await call(ownerApp, "Email/query", { filter })).ids;
	assert.deepEqual(await query({ "kite:screening": true }), [held], "the owner's held mail, not the member's");
	assert.deepEqual(await query(null), [kept], "every other query leaves held mail out");
	assert.deepEqual(await query({ "kite:screening": false }), [kept]);
	assert.deepEqual(
		await query({ operator: "OR", conditions: [{ "kite:screening": true }, { inMailbox: "mbx-own~inbox" }] }),
		[held, kept],
	);
	assert.equal(
		(await call(ownerApp, "Email/query", { filter: { "kite:screening": "yes" } })).error?.type,
		"invalidArguments",
	);
	assert.deepEqual((await call(plain, "Email/query", {})).ids, [kept]);
	const email = (await get(ownerApp, [held], ["mailboxIds", "threadId"]))[held];
	assert.deepEqual(email.mailboxIds, { "mbx-own": true }, "held mail is in its Kite mailbox, in no folder of it");
	assert.deepEqual((await call(ownerApp, "Thread/get", { ids: ["thr-held"] })).list[0].emailIds, [kept, held]);
	assert.deepEqual((await call(plain, "Thread/get", { ids: ["thr-held"] })).list[0].emailIds, [kept]);

	// It leaves the Screener by a decision about its sender: an app may mark it read, not move, snooze or delete it.
	const set = await call(ownerApp, "Email/set", {
		update: {
			[held]: { "keywords/$seen": true },
		},
	});
	assert.deepEqual(Object.keys(set.updated), [held]);
	const refused = await call(ownerApp, "Email/set", {
		update: { [held]: { mailboxIds: { "mbx-own~inbox": true } } },
		destroy: [held],
	});
	assert.equal(refused.notUpdated[held].type, "forbidden");
	assert.equal(refused.notDestroyed[held].type, "forbidden");
	const snoozed = await call(ownerApp, "Email/set", {
		update: { [held]: { "kite:snoozedUntil": new Date(Date.now() + DAY).toISOString() } },
	});
	assert.equal(snoozed.notUpdated[held].type, "forbidden", "held mail leaves the Screener by a decision");

	// Approved: the app sees an update, a client without the capability a new email.
	const beforeApproval = await state(ownerApp);
	const plainBefore = await state(plain);
	run("UPDATE messages SET status = 'received' WHERE id = ?", held);
	assert.deepEqual((await changes(ownerApp, beforeApproval)).updated, [held]);
	assert.deepEqual((await changes(plain, plainBefore)).created, [held]);
	assert.deepEqual((await call(ownerApp, "Email/query", { filter: { "kite:screening": true } })).ids, []);
	// Held mail changes no Mailbox counts, so Mailbox/changes skips its log.
	const quiet = await state(ownerApp);
	insert({ status: "screening" });
	const mailboxChanges = await changes(ownerApp, quiet, "Mailbox/changes");
	assert.deepEqual(mailboxChanges.all, []);
	assert.equal(mailboxChanges.newState, await state(ownerApp));
});

test("pruning keeps the floor of a held key, so an app's state that needs a pruned held row is refused", async (t) => {
	const { env, app, insert, state, changes, database } = await fixture(t);
	const ctx = app("owner");
	insert({ status: "screening" });
	const old = await state(ctx);
	insert({ status: "screening" });
	database.db.exec("UPDATE mail_changes SET created_at = 1");
	const later = new Date(Date.now() + 31 * DAY);
	assert.ok((await lib.pruneMailChanges(env, later)) > 0);
	assert.ok(database.db.prepare("SELECT seq FROM mail_change_floors WHERE mailbox_id = 'mbx-own~held'").get());
	assert.equal((await changes(ctx, old)).error?.type, "cannotCalculateChanges");
	// An idle run reads the oldest row and stops.
	insert();
	const statements = [];
	const prepare = database.prepare.bind(database);
	database.prepare = (sql) => {
		statements.push(sql);
		return prepare(sql);
	};
	assert.equal(await lib.pruneMailChanges(env, new Date()), 0);
	database.prepare = prepare;
	assert.deepEqual(statements, ["SELECT created_at AS createdAt FROM mail_changes ORDER BY seq LIMIT 1"]);
});

test("kite:unreadEmails and kite:totalEmails count as the web does, and their changes reach Mailbox/changes", async (t) => {
	const { app, key, call, run, insert, state, changes } = await fixture(t);
	run(
		"INSERT INTO folders (id, user_id, mailbox_id, name, color, color_is_custom, created_at) VALUES ('fld-1', 'owner', 'mbx-own', 'Bills', '#e65454', 1, 1)",
	);
	const later = Math.floor(Date.now() / 1000) + 3_600;
	const fresh = insert({});
	insert({ read: 1 });
	const snoozed = insert({ snoozed_until: later });
	insert({ snoozed_until: 1_000 });
	insert({ status: "screening" });
	insert({ folder_id: "fld-1" });
	insert({ folder_id: "fld-1", read: 1, snoozed_until: later });
	insert({ status: "archived" });
	insert({ direction: "outbound", status: "sent", read: 0 });
	const owner = app("owner");
	const asked = ["id", "totalEmails", "unreadEmails", "kite:totalEmails", "kite:unreadEmails"];
	const counts = async (ctx, using) =>
		Object.fromEntries(
			(await call(ctx, "Mailbox/get", { ids: null, properties: asked }, using)).list.map((mailbox) => [
				mailbox.id,
				mailbox,
			]),
		);
	const first = await counts(owner);
	// RFC 8621 keeps snoozed mail in the Inbox; the web, and so kite:unreadEmails, leaves it out until it comes back.
	assert.deepEqual(
		[first["mbx-own~inbox"].unreadEmails, first["mbx-own~inbox"]["kite:unreadEmails"]],
		[3, 2],
		JSON.stringify(first["mbx-own~inbox"]),
	);
	assert.deepEqual([first["mbx-own~inbox"].totalEmails, first["mbx-own~inbox"]["kite:totalEmails"]], [4, 3]);
	assert.deepEqual(
		[first["mbx-own~f~fld-1"]["kite:totalEmails"], first["mbx-own~f~fld-1"]["kite:unreadEmails"]],
		[2, 1],
		"a folder counts all its mail, snoozed too",
	);
	assert.equal(first["mbx-own~archive"]["kite:totalEmails"], 1);
	assert.equal(first["mbx-own~sent"]["kite:unreadEmails"], 0, "sent mail is never unread");
	assert.deepEqual(
		[first["mbx-own"]["kite:totalEmails"], first["mbx-own"]["kite:unreadEmails"]],
		[8, 5],
		"the whole mailbox counts everything but the Screener",
	);
	assert.deepEqual([first["mbx-team~inbox"]["kite:totalEmails"], first["mbx-team~inbox"]["kite:unreadEmails"]], [0, 0]);
	// Only for a request that names urn:kite:app, and never in the default list.
	assert.ok(Object.values(await counts(owner, CORE)).every((mailbox) => !("kite:unreadEmails" in mailbox)));
	assert.ok(Object.values(await counts(key("owner"))).every((mailbox) => !("kite:unreadEmails" in mailbox)));
	const plain = (await call(owner, "Mailbox/get", { ids: ["mbx-own~inbox"] })).list[0];
	assert.ok(!("kite:unreadEmails" in plain) && "unreadEmails" in plain);

	// Waking the snoozed message and reading another are counts-only changes that name the Kite counts.
	const since = await state(owner);
	const plainSince = await state(owner, CORE);
	const set = await call(owner, "Email/set", {
		update: { [snoozed]: { "kite:snoozedUntil": null }, [fresh]: { "keywords/$seen": true } },
	});
	assert.deepEqual(Object.keys(set.updated ?? {}).sort(), [fresh, snoozed].sort(), JSON.stringify(set));
	const moved = await changes(owner, since, "Mailbox/changes");
	assert.ok(moved.updated.includes("mbx-own~inbox"), JSON.stringify(moved));
	assert.deepEqual(moved.updatedProperties, [
		"totalEmails",
		"unreadEmails",
		"totalThreads",
		"unreadThreads",
		"kite:unreadEmails",
		"kite:totalEmails",
	]);
	assert.deepEqual(
		(await changes(owner, plainSince, "Mailbox/changes", CORE)).updatedProperties,
		["totalEmails", "unreadEmails", "totalThreads", "unreadThreads"],
		"a request without the capability is told of the four RFC 8621 counts only",
	);
	const after = (await counts(owner))["mbx-own~inbox"];
	assert.deepEqual([after.unreadEmails, after["kite:unreadEmails"]], [2, 2], JSON.stringify(after));
});

test("asked for the Kite counts, Mailbox/get reads the messages once, and the RFC 8621 counts stay the same", async (t) => {
	const { app, call, insert, database } = await fixture(t);
	insert({});
	insert({ snoozed_until: Math.floor(Date.now() / 1000) + 3_600 });
	insert({ mailbox_id: "mbx-team" });
	insert({ mailbox_id: "mbx-team", read: 1 });
	// Drafts and templates are their author's alone: neither user's JMAP counts see the other's.
	for (const user_id of ["owner", "member"])
		for (const status of ["draft", "template"])
			insert({ mailbox_id: "mbx-team", user_id, status, direction: "outbound" });
	const statements = [];
	const prepare = database.db.prepare.bind(database.db);
	database.db.prepare = (sql) => {
		statements.push(sql);
		return prepare(sql);
	};
	const rfc = ["id", "totalEmails", "unreadEmails", "totalThreads", "unreadThreads"];
	const read = async (ctx, properties) => {
		statements.length = 0;
		const list = (await call(ctx, "Mailbox/get", { ids: null, properties })).list;
		const scans = statements.filter((sql) => /from "messages"/i.test(sql) && /group by/i.test(sql)).length;
		return { list, scans };
	};
	for (const user of ["owner", "member"]) {
		const plain = await read(app(user), rfc);
		const kite = await read(app(user), [...rfc, "kite:unreadEmails", "kite:totalEmails"]);
		const strip = (list) => list.map((mailbox) => Object.fromEntries(rfc.map((name) => [name, mailbox[name]])));
		assert.deepEqual(strip(kite.list), strip(plain.list), `${user}: the same RFC 8621 counts`);
		// The database keeps prepared statements, so only the first of each is seen.
		if (user === "owner") {
			assert.equal(plain.scans, 1, "one grouped read without the Kite counts");
			assert.equal(kite.scans, 2, "the web's two grouped reads (mail, then drafts and templates), nothing more");
		}
	}
	const team = Object.fromEntries((await read(app("member"), [...rfc, "kite:totalEmails"])).list.map((m) => [m.id, m]));
	assert.equal(team["mbx-team"].totalEmails, 4, "the two received, the member's own draft and template");
	assert.equal(team["mbx-team"]["kite:totalEmails"], 5, "the web also counts the owner's template, as it always has");
});

test("kite:color: each Kite mailbox's mark, a folder's chosen colour, and a choice logged for its user alone", async (t) => {
	const { app, call, run, state, changes, insert } = await fixture(t);
	run(
		"INSERT INTO folders (id, user_id, mailbox_id, name, color, color_is_custom, created_at) VALUES ('fld-1', 'owner', 'mbx-own', 'Bills', '#e65454', 1, 1), ('fld-2', 'owner', 'mbx-own', 'Plain', '#2563eb', 0, 1)",
	);
	const owner = app("owner");
	const colors = async (ctx) =>
		Object.fromEntries(
			(await call(ctx, "Mailbox/get", { ids: null, properties: ["kite:color"] })).list.map((mailbox) => [
				mailbox.id,
				mailbox["kite:color"],
			]),
		);
	const first = await colors(owner);
	assert.match(first["mbx-own"], /^#[0-9a-f]{6}$/);
	assert.match(first["mbx-team"], /^#[0-9a-f]{6}$/);
	assert.notEqual(first["mbx-own"], first["mbx-team"], "automatic colours differ while there are enough");
	assert.equal(first["mbx-own~inbox"], null);
	assert.equal(first["mbx-own~f~fld-1"], "#e65454");
	assert.equal(first["mbx-own~f~fld-2"], null, "the default blue is no choice");

	const ownerStart = await state(owner);
	const memberStart = await state(app("member"));
	run(
		"INSERT INTO user_preferences (user_id, layout, updated_at) VALUES ('owner', ?, 1)",
		JSON.stringify({ labelColors: { mailboxes: { "mbx-team": "green" } } }),
	);
	assert.equal((await colors(owner))["mbx-team"], "#1f9a46");
	const mine = await changes(owner, ownerStart, "Mailbox/changes");
	assert.ok(mine.updated.includes("mbx-team"), JSON.stringify(mine));
	assert.equal(mine.updatedProperties, null);
	// The member reads the same mailbox but not the owner's colours: nothing for them.
	assert.deepEqual((await changes(app("member"), memberStart, "Mailbox/changes")).all, []);
	assert.notEqual((await colors(app("member")))["mbx-team"], "#1f9a46");
	// Mail in the shared mailbox touches it for the member too: still only its counts, never the owner's colour row.
	const memberMail = await state(app("member"));
	run(
		"UPDATE user_preferences SET layout = ? WHERE user_id = 'owner'",
		JSON.stringify({ labelColors: { mailboxes: { "mbx-team": "purple" } } }),
	);
	insert({ mailbox_id: "mbx-team" });
	const shared = await changes(app("member"), memberMail, "Mailbox/changes");
	assert.ok(shared.updated.includes("mbx-team"), JSON.stringify(shared));
	assert.ok(Array.isArray(shared.updatedProperties), "the owner's colour does not make the member reread it whole");
	run(
		"UPDATE user_preferences SET layout = ? WHERE user_id = 'owner'",
		JSON.stringify({ labelColors: { mailboxes: { "mbx-team": "green" } } }),
	);

	// Only the entries that changed, and a layout change without colours logs nothing.
	const next = await state(owner);
	run(
		"UPDATE user_preferences SET layout = ? WHERE user_id = 'owner'",
		JSON.stringify({ labelColors: { mailboxes: { "mbx-team": "green", "mbx-own": "red" } }, density: "compact" }),
	);
	const second = await changes(owner, next, "Mailbox/changes");
	assert.ok(second.updated.includes("mbx-own") && !second.updated.includes("mbx-team"), JSON.stringify(second));
	const third = await state(owner);
	run("UPDATE user_preferences SET layout = json_set(layout, '$.density', 'cozy') WHERE user_id = 'owner'");
	assert.equal(await state(owner), third);
	run("UPDATE user_preferences SET layout = 'not json' WHERE user_id = 'owner'");
	assert.ok((await changes(owner, third, "Mailbox/changes")).updated.includes("mbx-own"), "cleared by a bad layout");
});

test("a set method's newState never folds in another actor's change to the same email or folder", async (t) => {
	const { app, call, insert, run, state, changes, database } = await fixture(t);
	const ctx = app("owner");
	const id = insert();
	// Another device changes the same email after this call's write, before its newState is read.
	const restore = intercept(database, /SELECT seq, type, object_id AS objectId/, () =>
		run("UPDATE messages SET starred = 1 WHERE id = ?", id),
	);
	const set = await call(ctx, "Email/set", { update: { [id]: { "keywords/$seen": true } } });
	assert.equal(restore(), true);
	assert.notEqual(set.newState, await state(ctx));
	assert.deepEqual((await changes(ctx, set.newState)).updated, [id], "reported again from newState");

	const folder = (await call(ctx, "Mailbox/set", { create: { f: { parentId: "mbx-own", name: "Receipts" } } })).created
		.f.id;
	const renamed = intercept(database, /SELECT seq, type, object_id AS objectId/, () =>
		run("UPDATE folders SET name = 'Changed elsewhere' WHERE id = ?", folder.split("~f~")[1]),
	);
	const rename = await call(ctx, "Mailbox/set", { update: { [folder]: { name: "Bills" } } });
	assert.equal(renamed(), true);
	assert.notEqual(rename.newState, await state(ctx));
	assert.ok((await changes(ctx, rename.newState, "Mailbox/changes")).updated.includes(folder));

	// Trashing, and a draft written and deleted, stay exact.
	const trashed = await call(ctx, "Email/set", { destroy: [id] });
	assert.deepEqual(trashed.destroyed, [id]);
	assert.equal(trashed.newState, await state(ctx));
});

/** Runs `effect` once, right before the first statement whose SQL matches `pattern` is prepared. */
function intercept(database, pattern, effect) {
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

test("kite:bodyUnavailable says that the text stands in for a body the store refuses, to an app that asks", async (t) => {
	const { app, key, call, insert, env } = await fixture(t);
	const stored = (id) => insert({ id, text_body: "A long letter", html_body_key: `bodies/${id}.html`, body_size: 400 });
	const [bad, good, plain] = [stored("bad"), stored("good"), insert({ id: "plain", text_body: "Hi" })];
	let refuses = true;
	env.BUCKET = {
		head: async () => null,
		get: async (name) => {
			if (refuses && name === "bodies/bad.html") throw new Error("the key is off");
			return { text: async () => "<p>A long letter</p>" };
		},
	};
	const ids = [bad, good, plain];
	const ask = (ctx, properties) =>
		call(ctx, "Email/get", { ids, properties, fetchHTMLBodyValues: true });
	const allowed = async (ctx, properties) => {
		const { list, notFound } = await ask(ctx, properties);
		assert.deepEqual([list.map((email) => email.id), notFound], [ids, []]);
		return list;
	};
	const marks = (list) => list.map((email) => email["kite:bodyUnavailable"]);
	assert.deepEqual(marks(await allowed(app("owner"), ["kite:bodyUnavailable", "bodyValues"])), [true, false, false]);
	assert.deepEqual(marks(await allowed(app("owner"), ["kite:bodyUnavailable"])), [true, false, false]);
	for (const [ctx, properties] of [
		[app("owner"), ["bodyValues"]],
		[app("owner"), undefined],
		[key("owner"), ["kite:bodyUnavailable", "bodyValues"]],
	]) {
		const refused = await ask(ctx, properties);
		assert.equal(refused.error?.type, "serverFail", JSON.stringify(refused));
		assert.ok(!JSON.stringify(refused).includes("A long letter"));
	}
	const update = { bad: { "kite:bodyUnavailable": true, "keywords/$seen": true } };
	assert.ok("bad" in (await call(app("owner"), "Email/set", { update })).updated, "sent back as it was given");
	const generic = await call(key("owner"), "Email/set", {
		update: { bad: { bodyValues: { t: { value: "A long letter" } }, "keywords/$seen": true } },
	});
	assert.equal(generic.notUpdated?.bad?.type, "serverFail", JSON.stringify(generic));
	refuses = false;
	assert.deepEqual(marks(await allowed(app("owner"), ["kite:bodyUnavailable"])), [false, false, false]);
});
