import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { countWaves } from "./support/d1-waves.mjs";

// The reader's Newer and Older come from the open message's neighbours, never from the whole folder. These tests
// compare every answer with the order the whole folder used to give (unread entries first, then read ones, each
// newest first, one entry per conversation in conversation view), and pin that the answer stays two ids and two
// database round trips after the session, however large the folder is.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = makeBundleDirectory("kite-message-navigation-");
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export { GET as navigate } from "./src/app/api/messages/navigation/route.ts";
			export { GET as listMessages } from "./src/app/api/messages/route.ts";
			export * from "./src/lib/messages/navigation-utils.ts";
			export * from "./src/components/messages/reader-step-queue-utils.ts";
			export { positionRequestPath } from "./src/components/messages/message-detail-navigation-utils.ts";
		`,
		resolveDir: root,
		sourcefile: "message-navigation-entry.ts",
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

async function fixture(t, { trace = false } = {}) {
	const database = new m.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await m.applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES
			('owner', 'owner@example.test', 'hash', 'Owner', 'user', 1),
			('other', 'other@example.test', 'hash', 'Other', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('domain', 'owner', 'example.test', 'zone', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES
			('home', 'owner', 'domain', 'owner', 'personal', 1),
			('work', 'owner', 'domain', 'work', 'personal', 1),
			('private', 'other', 'domain', 'other', 'personal', 1);
	`);
	const waves = trace ? countWaves(database) : null;
	const env = { DB: waves ? waves.database : database, KITE_RUNTIME: "node" };
	globalThis.__kiteNodeEnv = env;
	t.after(() => {
		delete globalThis.__kiteNodeEnv;
	});
	const session = await m.createSession({ DB: database, KITE_RUNTIME: "node" }, "owner");
	const request = (path) =>
		new Request(`https://kite.test${path}`, { headers: { Authorization: `Bearer ${session}` } });
	const get = async (handler, path) => {
		const response = await handler(request(path));
		const text = await response.text();
		const body = JSON.parse(text);
		// The neighbours; how the open entry was counted is checked on its own below.
		const neighbours =
			response.ok && "previousId" in body ? { previousId: body.previousId, nextId: body.nextId } : body;
		return { status: response.status, bytes: text.length, body: neighbours, openUnread: body.openUnread };
	};
	return { database, get, request, waves };
}

/** A small pseudo-random generator, so a failure can be replayed from its seed. */
function random(seed) {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
}

function seedMessages(database, seed, count, { unread = 0.5, dates = 25, threads = 6 } = {}) {
	const next = random(seed);
	const threadIds = Array.from({ length: threads }, (_, index) => `t${index + 1}`);
	const pick = (values) => values[Math.floor(next() * values.length)];
	const rows = Array.from({ length: count }, (_, index) => ({
		// Ids out of the order of their dates, and dates with ties, so both halves of the order are exercised.
		id: `msg-${String(Math.floor(next() * 1e6)).padStart(6, "0")}-${index}`,
		mailbox: pick(["home", "home", "work", "private"]),
		thread: next() < 0.66 ? pick(threadIds) : null,
		direction: next() < 0.85 ? "inbound" : "outbound",
		read: next() < unread ? 0 : 1,
		status: next() < 0.8 ? "received" : "archived",
		created: 1 + Math.floor(next() * dates),
	}));
	const insert = database.db.prepare(`
		INSERT INTO messages (id, user_id, mailbox_id, thread_id, direction, from_addr, to_addr, subject, status, read, created_at)
		VALUES (?, ?, ?, ?, ?, 'sam@partner.test', 'owner@example.test', 'Subject', ?, ?, ?)`);
	for (const row of rows)
		insert.run(
			row.id,
			row.mailbox === "private" ? "other" : "owner",
			row.mailbox,
			row.thread,
			row.direction,
			row.status,
			row.read,
			row.created,
		);
	return database.db
		.prepare(
			"SELECT rowid AS r, id, mailbox_id, thread_id, direction, read, status, folder_id, created_at FROM messages",
		)
		.all();
}

const FOLDERS = {
	inbox: (row) => row.direction === "inbound" && row.status === "received" && row.folder_id === null,
	archived: (row) => row.status === "archived",
};

/** The reader's order as the whole folder gave it, and the open message's place in it. */
function readerOrder(rows, { folder, grouped, opened, messageId, mailboxes = ["home", "work"] }) {
	const inScope = (row) => mailboxes.includes(row.mailbox_id) && FOLDERS[folder](row);
	const unreadState = (row) => row.direction === "inbound" && row.read === 0;
	const key = (row) => `${row.thread_id ?? row.id}|${row.mailbox_id}`;
	const newer = (a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
	const inFolder = rows.filter(inScope);
	let entries;
	if (!grouped) {
		entries = inFolder.map((row) => ({ id: row.id, row, key: row.id, unread: unreadState(row) || opened.has(row.id) }));
	} else {
		const byKey = new Map();
		for (const row of inFolder) {
			const members = byKey.get(key(row)) ?? [];
			members.push(row);
			byKey.set(key(row), members);
		}
		entries = [...byKey].map(([conversation, members]) => {
			// The list's conversation row: the newest message, the one stored last on a tie.
			const head = members.reduce((best, row) =>
				row.created_at > best.created_at || (row.created_at === best.created_at && row.r > best.r) ? row : best,
			);
			const openedHere = rows.some((row) => opened.has(row.id) && key(row) === conversation);
			return { id: head.id, row: head, key: conversation, unread: members.some(unreadState) || openedHere };
		});
	}
	entries.sort((a, b) => newer(b.row, a.row));
	const ordered = [...entries.filter((entry) => entry.unread), ...entries.filter((entry) => !entry.unread)];
	const open = rows.find((row) => row.id === messageId);
	const index =
		open && inScope(open) ? ordered.findIndex((entry) => entry.key === (grouped ? key(open) : open.id)) : -1;
	return { ordered, index };
}

function expectedNeighbours(rows, query) {
	const { ordered, index } = readerOrder(rows, query);
	if (index < 0) return { previousId: null, nextId: null, openUnread: false };
	return {
		previousId: ordered[index - 1]?.id ?? null,
		nextId: ordered[index + 1]?.id ?? null,
		openUnread: ordered[index].unread,
	};
}

function expectedPosition(rows, query) {
	const { ordered, index } = readerOrder(rows, query);
	if (index < 0) return { position: null, total: null, openUnread: false };
	return { position: index + 1, total: ordered.length, openUnread: ordered[index].unread };
}

const path = ({ folder, grouped, opened, messageId, scope = "" }) => {
	const params = new URLSearchParams({ folder, messageId });
	if (grouped) params.set("group", "thread");
	if (opened.size) params.set("unread", [...opened].join(","));
	return `/api/messages/navigation?${params}${scope}`;
};

test("the neighbours are the ones the whole folder's order gave, in both views, with opened mail kept unread", async (t) => {
	for (const seed of [1, 7, 42]) {
		const { database, get } = await fixture(t);
		const rows = seedMessages(database, seed, 70);
		const next = random(seed + 1);
		const someOpened = new Set(rows.filter(() => next() < 0.15).map((row) => row.id));
		for (const folder of Object.keys(FOLDERS))
			for (const grouped of [false, true])
				for (const opened of [new Set(), someOpened])
					for (const messageId of [...rows.map((row) => row.id), "missing"]) {
						const query = { folder, grouped, opened, messageId };
						const answer = await get(m.navigate, path(query));
						assert.equal(answer.status, 200);
						assert.deepEqual(
							{ ...answer.body, openUnread: answer.openUnread },
							expectedNeighbours(rows, query),
							`seed ${seed}, ${folder}, ${grouped ? "conversations" : "flat"}, ${opened.size} opened, ${messageId}`,
						);
					}
	}
});

test("unread entries far from the open one are found too, past the conversation view's first rows", async (t) => {
	// Few unread among many read ones: the next unread conversation usually lies further than one window of rows.
	const { database, get } = await fixture(t);
	const rows = seedMessages(database, 11, 600, { unread: 0.02, dates: 500, threads: 120 });
	const next = random(12);
	const sample = rows.filter((row) => row.read === 0 || next() < 0.06).map((row) => row.id);
	const someOpened = new Set(sample.filter(() => next() < 0.3));
	for (const grouped of [false, true])
		for (const opened of [new Set(), someOpened])
			for (const messageId of sample) {
				const query = { folder: "inbox", grouped, opened, messageId };
				const answer = await get(m.navigate, path(query));
				assert.deepEqual(
					{ ...answer.body, openUnread: answer.openUnread },
					expectedNeighbours(rows, query),
					`${grouped ? "conversations" : "flat"}, ${opened.size} opened, ${messageId}`,
				);
			}
});

test("conversation view steps between the list's conversation rows", async (t) => {
	const { database, get } = await fixture(t);
	seedMessages(database, 3, 60);
	const list = await get(m.listMessages, "/api/messages?direction=inbound&status=received&group=thread&limit=100");
	const listed = list.body.messages.map((message) => message.id);
	// From any row, Newer leads to the first entry and Older from there visits every row of the list once.
	const start = listed[Math.floor(listed.length / 2)];
	let at = start;
	for (;;) {
		const { body } = await get(m.navigate, path({ folder: "inbox", grouped: true, opened: new Set(), messageId: at }));
		if (!body.previousId) break;
		at = body.previousId;
	}
	const visited = [at];
	for (;;) {
		const { body } = await get(m.navigate, path({ folder: "inbox", grouped: true, opened: new Set(), messageId: at }));
		if (!body.nextId) break;
		at = body.nextId;
		visited.push(at);
	}
	assert.deepEqual([...visited].sort(), [...listed].sort());
});

test("the answer is two ids and two round trips after the session, whatever the folder's size", async (t) => {
	const { database, get, waves } = await fixture(t, { trace: true });
	const insert = database.db.prepare(`
		INSERT INTO messages (id, user_id, mailbox_id, thread_id, direction, from_addr, to_addr, subject, status, read, created_at)
		VALUES (?, 'owner', 'home', ?, 'inbound', 'sam@partner.test', 'owner@example.test', 'Subject', 'received', ?, ?)`);
	// A large Inbox, nearly all of it read, with a few unread conversations at the top and one old unread message deep
	// down, whose conversation (thread-5: big-00005, big-01205, big-02405) is listed by its newest, read, message.
	database.db.transaction(() => {
		for (let index = 0; index < 3000; index++)
			insert.run(
				`big-${String(index).padStart(5, "0")}`,
				`thread-${index % 1200}`,
				index >= 2995 || index === 5 ? 0 : 1,
				index,
			);
	})();
	const measure = async (grouped, messageId) => {
		const query = { folder: "inbox", grouped, opened: new Set(), messageId, scope: "&mailboxId=home" };
		const measured = await waves.measure(() => get(m.navigate, path(query)));
		assert.ok(measured.result.bytes < 80, `${measured.result.bytes} bytes`);
		// Whether a statement may look among the unread conversations (O(unread), the one costly query). For an unread
		// entry in conversation view it is part of the neighbour query, guarded so it runs only past a full window; for a
		// read entry it is the fallback for the newest one, and no statement holds it unless needed.
		const unreadKeys = measured.log.some(({ sql }) => /case when .* then \(select h\.id/.test(sql));
		return { body: measured.result.body, roundTrips: measured.roundTrips, unreadKeys };
	};
	// The session, the mailbox scope, the open entry, then every neighbour query at once.
	for (const grouped of [false, true])
		assert.deepEqual(await measure(grouped, "big-02996"), {
			body: { previousId: "big-02997", nextId: "big-02995" },
			roundTrips: 4,
			unreadKeys: grouped,
		});
	// The last unread one at the top steps to the old unread one; in conversation view the same statement looks among
	// the unread conversations once the rows near the open one hold none, so it takes no more round trips.
	for (const [grouped, nextId] of [
		[false, "big-00005"],
		[true, "big-02405"],
	])
		assert.deepEqual(await measure(grouped, "big-02995"), {
			body: { previousId: "big-02996", nextId },
			roundTrips: 4,
			unreadKeys: grouped,
		});
	// A read entry in the middle finds its Newer among the read ones; the oldest unread one, its fallback, is not looked
	// for. Only the newest read entry needs it, one round trip later.
	assert.deepEqual(await measure(true, "big-02000"), {
		body: { previousId: "big-02001", nextId: "big-01999" },
		roundTrips: 4,
		unreadKeys: false,
	});
	assert.deepEqual(await measure(true, "big-02994"), {
		body: { previousId: "big-02405", nextId: "big-02993" },
		roundTrips: 5,
		unreadKeys: true,
	});
	// The last unread one steps to the newest read one, and the oldest read one has nothing older.
	assert.deepEqual((await measure(false, "big-00005")).body, { previousId: "big-02995", nextId: "big-02994" });
	assert.deepEqual((await measure(true, "big-01205")).body, { previousId: "big-02995", nextId: "big-02994" });
	assert.deepEqual((await measure(false, "big-00000")).body, { previousId: "big-00001", nextId: null });
});

test("with several mailboxes each mailbox looks past its own window before their answers are compared", async (t) => {
	// The open unread entry is dated 1000. Home's next unread one is dated 100, right below it in Home; Work's is dated
	// 799, behind 200 read ones. Work's is the nearer, so it is Older, though only Home's is inside a window.
	const { database, get } = await fixture(t);
	const insert = database.db.prepare(`
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, created_at)
		VALUES (?, 'owner', ?, 'inbound', 'sam@partner.test', 'owner@example.test', 'Subject', 'received', ?, ?)`);
	database.db.transaction(() => {
		insert.run("home-open", "home", 0, 1000);
		insert.run("home-unread", "home", 0, 100);
		for (let created = 999; created >= 800; created--) insert.run(`work-read-${created}`, "work", 1, created);
		insert.run("work-unread", "work", 0, 799);
	})();
	for (const grouped of [false, true]) {
		const answer = await get(m.navigate, path({ folder: "inbox", grouped, opened: new Set(), messageId: "home-open" }));
		assert.deepEqual(answer.body, { previousId: null, nextId: "work-unread" }, grouped ? "conversations" : "flat");
	}
});

test("a message read while its neighbours are looked up is never its own neighbour", async (t) => {
	const { database, get } = await fixture(t);
	const insert = database.db.prepare(`
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, created_at)
		VALUES (?, 'owner', 'home', 'inbound', 'sam@partner.test', 'owner@example.test', 'Subject', 'received', ?, ?)`);
	insert.run("newest", 0, 3);
	insert.run("older", 1, 2);
	insert.run("oldest", 1, 1);
	// The open entry is read as unread; the mark-read lands before the neighbour queries, which then see it read and,
	// past the last unread one, look for the newest read entry: the open message itself unless it is left out.
	const env = globalThis.__kiteNodeEnv;
	const markReadAfterOpenEntry = (statement, sql) =>
		new Proxy(statement, {
			get(object, key) {
				const value = Reflect.get(object, key);
				if (key === "bind") return (...values) => markReadAfterOpenEntry(value.apply(object, values), sql);
				if ((key === "all" || key === "raw") && sql.includes(" as unread"))
					return async (...args) => {
						const result = await value.apply(object, args);
						database.db.prepare("UPDATE messages SET read = 1 WHERE id = 'newest'").run();
						return result;
					};
				return typeof value === "function" ? value.bind(object) : value;
			},
		});
	const traced = new Proxy(database, {
		get(object, key) {
			const value = Reflect.get(object, key);
			if (key === "prepare") return (sql) => markReadAfterOpenEntry(value.call(object, sql), sql);
			if (key === "withSession") return () => traced;
			return typeof value === "function" ? value.bind(object) : value;
		},
	});
	globalThis.__kiteNodeEnv = { ...env, DB: traced };
	for (const grouped of [false, true]) {
		database.db.prepare("UPDATE messages SET read = 0 WHERE id = 'newest'").run();
		const answer = await get(
			m.navigate,
			path({ folder: "inbox", grouped, opened: new Set(), messageId: "newest", scope: "&mailboxId=home" }),
		);
		assert.deepEqual(
			{ ...answer.body, openUnread: answer.openUnread },
			{ previousId: null, nextId: "older", openUnread: true },
			grouped ? "conversations" : "flat",
		);
	}
});

test("the request names the open message, and only well-formed opened ids count", async (t) => {
	const { get } = await fixture(t);
	assert.equal((await get(m.navigate, "/api/messages/navigation?folder=inbox")).status, 400);
	assert.deepEqual(m.parseOpenedIds(" a ,b,a,,'x' OR 1=1,c-1 "), ["a", "b", "c-1"]);
	// Delivered mail has ids of 68 characters.
	const delivered = `msg_${"0123456789abcdef".repeat(4)}`;
	assert.deepEqual(m.parseOpenedIds(`${delivered},${"x".repeat(200)}`), [delivered]);
	const many = Array.from({ length: 80 }, (_, index) => `m${index}`).join(",");
	assert.deepEqual(m.parseOpenedIds(many).length, m.NAVIGATION_OPENED_LIMIT);
	assert.equal(m.parseOpenedIds(many).at(-1), "m79", "the newest are kept");
});

/** Every statement the work runs, with the values bound to it, for EXPLAIN QUERY PLAN. */
function recordStatements(database) {
	const statements = [];
	const statement = (target, sql) =>
		new Proxy(target, {
			get(object, key) {
				const value = Reflect.get(object, key);
				if (key === "bind")
					return (...values) => {
						const bound = value.apply(object, values);
						statements.push({ sql, params: bound.params });
						return statement(bound, sql);
					};
				return typeof value === "function" ? value.bind(object) : value;
			},
		});
	const traced = new Proxy(database, {
		get(object, key) {
			const value = Reflect.get(object, key);
			if (key === "prepare") return (sql) => statement(value.call(object, sql), sql);
			if (key === "withSession") return () => traced;
			return typeof value === "function" ? value.bind(object) : value;
		},
	});
	return { traced, statements };
}

test("with several mailboxes every neighbour query still walks a mailbox's date index, never the whole folder", async (t) => {
	const { database, get } = await fixture(t);
	const { traced, statements } = recordStatements(database);
	globalThis.__kiteNodeEnv = { DB: traced, KITE_RUNTIME: "node" };
	const insert = database.db.prepare(`
		INSERT INTO messages (id, user_id, mailbox_id, thread_id, direction, from_addr, to_addr, subject, status, read, created_at)
		VALUES (?, 'owner', ?, ?, 'inbound', 'sam@partner.test', 'owner@example.test', 'Subject', 'received', ?, ?)`);
	database.db.transaction(() => {
		for (let index = 0; index < 2000; index++)
			insert.run(
				`many-${String(index).padStart(5, "0")}`,
				index % 2 ? "home" : "work",
				`thread-${index % 700}`,
				index % 9 === 0 ? 0 : 1,
				index,
			);
	})();
	const plans = [];
	const scopes = ["", "&mailboxIds=home,work", "&mailboxId=home"];
	for (const scope of scopes)
		for (const grouped of [false, true])
			for (const opened of [new Set(), new Set(["many-01998", "many-00500"])])
				for (const messageId of ["many-01999", "many-01998", "many-01000", "many-00009", "many-00000"]) {
					statements.length = 0;
					const answer = await get(m.navigate, path({ folder: "inbox", grouped, opened, messageId, scope }));
					assert.equal(answer.status, 200);
					for (const { sql, params } of statements.filter(({ sql }) => /"messages"/.test(sql))) {
						const plan = database.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
						plans.push({ scope, grouped, messageId, sql, plan });
					}
				}
	// What made All mailboxes slow: with the mailboxes bound as one list, a query read every folder row of those
	// mailboxes on its side of the open message and sorted them (a SEARCH on the list beside a sort), and a conversation
	// check could read a whole folder per row. Each query now walks one mailbox's date index from the open message and
	// stops at its first match; the sorts left order one answer per mailbox, one conversation's rows or a bounded window.
	const problems = plans.flatMap(({ scope, grouped, messageId, plan }) => {
		const label = `${scope || "all"} ${grouped ? "conversations" : "flat"} ${messageId}`;
		const steps = plan.map((step) => step.detail).join(" | ");
		const children = (parent) => plan.filter((row) => row.parent === parent);
		const listOfMailboxes = (row) =>
			row.detail.startsWith("LIST SUBQUERY") &&
			children(row.id).some((child) => /^SCAN json_each\b/.test(child.detail));
		const folderRead = (row) =>
			/^SEARCH messages USING INDEX (?!sqlite_autoindex)/.test(row.detail) && !row.detail.includes("<expr>=?");
		// A common table expression read in full instead of inlined would show as a SCAN under its alias, or as
		// MATERIALIZE.
		const scans = plan.filter((row) =>
			/\bSCAN (messages|entry)\b|\bMATERIALIZE (folder|conversation)\b/.test(row.detail),
		);
		const sortedMailboxLists = plan.filter(
			(row) =>
				row.detail === "USE TEMP B-TREE FOR ORDER BY" &&
				children(row.parent).some(folderRead) &&
				children(row.parent).some(listOfMailboxes),
		);
		return [...scans, ...sortedMailboxLists].map((row) => `${label}: ${row.detail} in ${steps}`);
	});
	assert.deepEqual(problems, []);
	assert.ok(
		plans.some((plan) => plan.sql.includes("json_each") && plan.sql.includes(" as mb")),
		"ran per mailbox",
	);
});

test("count=1 gives the open entry's place and the total in the order Newer and Older walk", async (t) => {
	const scopes = [
		["", ["home", "work"]],
		["&mailboxId=work", ["work"]],
		["&mailboxIds=home,work", ["home", "work"]],
	];
	// Few dates, so conversations and entries often share a second.
	for (const [seed, dates] of [
		[2, 25],
		[9, 4],
		[31, 200],
	]) {
		const { database, get } = await fixture(t);
		const rows = seedMessages(database, seed, 70, { dates });
		const next = random(seed + 1);
		const someOpened = new Set(rows.filter(() => next() < 0.15).map((row) => row.id));
		for (const [scope, mailboxes] of scopes)
			for (const folder of Object.keys(FOLDERS))
				for (const grouped of [false, true])
					for (const opened of [new Set(), someOpened])
						for (const messageId of [...rows.map((row) => row.id), "missing"]) {
							const query = { folder, grouped, opened, messageId, scope, mailboxes };
							const answer = await get(m.navigate, `${path(query)}&count=1`);
							assert.equal(answer.status, 200);
							assert.deepEqual(
								{ ...answer.body, openUnread: answer.openUnread },
								expectedPosition(rows, query),
								`seed ${seed}, ${scope || "all"}, ${folder}, ${grouped ? "conversations" : "flat"}, ${opened.size} opened, ${messageId}`,
							);
						}
	}
});

test("the place follows Newer and Older from the first entry to the last, in an account view too", async (t) => {
	const { database, get } = await fixture(t);
	database.db.exec(`
		INSERT INTO external_accounts (id, user_id, mailbox_id, label, address, preset, imap_host, imap_port, imap_security, username, created_at, updated_at)
			VALUES ('acct', 'owner', 'home', 'Demo Gmail', 'me@gmail.com', 'gmail', 'imap.gmail.com', 993, 'tls', 'me@gmail.com', 1, 1);
	`);
	seedMessages(database, 4, 80);
	database.db.exec("UPDATE messages SET external_account_id = 'acct' WHERE mailbox_id = 'home' AND rowid % 2 = 0");
	for (const scope of ["", "&via=me%40gmail.com"])
		for (const grouped of [false, true]) {
			const query = { folder: "inbox", grouped, opened: new Set(), scope };
			const rows = database.db
				.prepare("SELECT id FROM messages WHERE status = 'received' AND direction = 'inbound' ORDER BY id")
				.all();
			let first = null;
			for (const { id } of rows) {
				const { body } = await get(m.navigate, `${path({ ...query, messageId: id })}&count=1`);
				if (body.position === 1) first = id;
				if (first) break;
			}
			assert.ok(first);
			let at = first;
			let place = 0;
			let total = null;
			while (at) {
				const { body } = await get(m.navigate, `${path({ ...query, messageId: at })}&count=1`);
				place += 1;
				total ??= body.total;
				assert.deepEqual({ position: body.position, total: body.total }, { position: place, total }, at);
				at = (await get(m.navigate, path({ ...query, messageId: at }))).body.nextId;
			}
			assert.equal(place, total, `${scope || "inbox"} ${grouped}`);
		}
});

test("count=1 keeps the mailbox scope, and without it the answer has no position or total", async (t) => {
	const { database, get, request } = await fixture(t);
	const insert = database.db.prepare(`
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, created_at)
		VALUES (?, ?, ?, 'inbound', 'sam@partner.test', 'owner@example.test', 'Subject', 'received', 0, ?)`);
	insert.run("mine", "owner", "home", 1);
	insert.run("theirs", "other", "private", 2);
	const query = { folder: "inbox", grouped: false, opened: new Set() };
	// A mailbox the user cannot access, alone or among their own: 404, and no count of it.
	for (const scope of ["&mailboxId=private", "&mailboxIds=home,private", "&mailboxId=missing"]) {
		const answer = await get(m.navigate, `${path({ ...query, messageId: "theirs", scope })}&count=1`);
		assert.equal(answer.status, 404, scope);
		assert.deepEqual(answer.body, { error: "Mailbox not found" });
	}
	// Another user's message has no place in any scope, and their mail is never counted.
	const outside = await get(m.navigate, `${path({ ...query, messageId: "theirs" })}&count=1`);
	assert.deepEqual(outside.body, { position: null, total: null, openUnread: false });
	const mine = await get(m.navigate, `${path({ ...query, messageId: "mine" })}&count=1`);
	assert.deepEqual(mine.body, { position: 1, total: 1, openUnread: true });
	const plain = await m.navigate(request(path({ ...query, messageId: "mine" })));
	assert.equal(await plain.text(), '{"previousId":null,"nextId":null,"openUnread":true}');
});

test("the count is one query after the open entry, through an index, whatever the scope", async (t) => {
	const { database, get, waves } = await fixture(t, { trace: true });
	const insert = database.db.prepare(`
		INSERT INTO messages (id, user_id, mailbox_id, thread_id, direction, from_addr, to_addr, subject, status, read, created_at)
		VALUES (?, 'owner', ?, ?, ?, 'sam@partner.test', 'owner@example.test', 'Subject', ?, ?, ?)`);
	const shapes = { inbox: ["inbound", "received"], sent: ["outbound", "sent"], archived: ["inbound", "archived"] };
	database.db.transaction(() => {
		for (const [folder, [direction, status]] of Object.entries(shapes))
			for (let index = 0; index < 600; index++)
				insert.run(
					`${folder}-${index}`,
					index % 2 ? "home" : "work",
					`${folder}-thread-${index % 200}`,
					direction,
					status,
					index % 9 === 0 ? 0 : 1,
					index,
				);
	})();
	const problems = [];
	for (const folder of [...Object.keys(shapes), "starred", "snoozed", "spam", "trash"])
		for (const scope of ["", "&mailboxId=home"])
			for (const grouped of [false, true])
				for (const opened of [new Set(), new Set(["inbox-9", "inbox-10"])]) {
					const messageId = `${shapes[folder] ? folder : "inbox"}-101`;
					const query = `${path({ folder, grouped, opened, messageId, scope })}&count=1`;
					const measured = await waves.measure(() => get(m.navigate, query));
					assert.equal(measured.result.status, 200);
					// The session, the mailbox scope, the open entry and the count (none for a message elsewhere).
					assert.equal(measured.roundTrips, shapes[folder] ? 4 : 3, query);
					for (const { sql } of measured.log.filter(({ sql }) => /"messages"/.test(sql))) {
						// Plans do not depend on the values bound, so each placeholder gets an empty string.
						const values = Array.from({ length: sql.split("?").length - 1 }, () => "[]");
						for (const { detail } of database.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values))
							if (
								/\bSCAN messages\b|\bMATERIALIZE (folder|conversation)\b/.test(detail) ||
								// The count itself reads the folder, never the whole mailbox by its conversation index.
								(sql.includes("count(*) as total") && /messages_mailbox_thread_key_idx \(mailbox_id=\?\)/.test(detail))
							)
								problems.push(`${query}: ${detail}`);
					}
				}
	assert.deepEqual(problems, []);
});

test("the reader asks for the count with its neighbours' own request, and the group they found the message in", () => {
	const path = "/api/messages/navigation?folder=inbox&messageId=b&unread=a";
	const answer = (openUnread) => ({ path, response: { previousId: "a", nextId: "c", openUnread } });
	assert.equal(m.positionRequestPath(answer(false), null), `${path}&count=1`);
	assert.equal(m.positionRequestPath(answer(true), null), `${path}&count=1&current=unread`);
	assert.equal(m.positionRequestPath(null, null), null);
	assert.equal(m.positionRequestPath({ path, response: null }, null), null);
});

test("the reader asks for no count while j and k presses still wait", () => {
	const answer = { path: "/api/messages/navigation?messageId=b", response: { openUnread: false } };
	const queued = m.queueStep(null, "b", "older");
	assert.equal(m.positionRequestPath(answer, queued), null);
	// The last press taken: nothing waits at the message it led to.
	assert.equal(m.positionRequestPath(answer, m.takeStep(queued, "b", "c")), `${answer.path}&count=1`);
	assert.equal(m.positionRequestPath(answer, m.takeStep(m.queueStep(queued, "b", "newer"), "b", "c")), null);
});

test("current=unread keeps the open entry in its group without touching the opened ids", async (t) => {
	const { database, get } = await fixture(t);
	const insert = database.db.prepare(`
		INSERT INTO messages (id, user_id, mailbox_id, thread_id, direction, from_addr, to_addr, subject, status, read, created_at)
		VALUES (?, 'owner', 'home', ?, 'inbound', 'sam@partner.test', 'owner@example.test', 'Subject', 'received', ?, ?)`);
	// The open conversation was found unread through an older message, read by the time of the count. The visit's
	// opened list is full, and its oldest entry is the newest message, which stays ahead of the open one.
	const opened = new Set(["newest"]);
	insert.run("newest", null, 1, 1000);
	insert.run("head", "talk", 1, 500);
	insert.run("child", "talk", 1, 400);
	for (let index = 1; index < m.NAVIGATION_OPENED_LIMIT; index++) {
		insert.run(`seen-${index}`, null, 1, index);
		opened.add(`seen-${index}`);
	}
	const query = { folder: "inbox", grouped: true, opened, messageId: "head" };
	const total = m.NAVIGATION_OPENED_LIMIT + 1;
	const kept = await get(m.navigate, `${path(query)}&count=1&current=unread`);
	assert.deepEqual(kept.body, { position: 2, total, openUnread: true });
	const read = await get(m.navigate, `${path(query)}&count=1`);
	assert.deepEqual(read.body, { position: total, total, openUnread: false });
});

test("j and k pressed before the neighbours are known are carried out one per message, and dropped elsewhere", () => {
	// Two presses on A: the first waits at A, the second joins it.
	let steps = m.queueStep(null, "A", "older");
	steps = m.queueStep(steps, "A", "older");
	assert.deepEqual(steps, { at: "A", from: null, directions: ["older", "older"] });
	// A's neighbours arrive: one step to B, the other waits at B; a press while still on A (on the way) joins it.
	steps = m.takeStep(steps, "A", "B");
	assert.deepEqual(steps, { at: "B", from: "A", directions: ["older"] });
	assert.equal(m.liveSteps(steps, "A"), steps);
	steps = m.queueStep(steps, "A", "newer");
	assert.deepEqual(steps.directions, ["older", "newer"]);
	// Once B is open, a press from A (after going Back) no longer joins B's queue; the steps waiting at B stay.
	const atB = m.arrivedAt(steps, "B");
	assert.deepEqual(atB, { at: "B", from: null, directions: ["older", "newer"] });
	assert.equal(m.arrivedAt(atB, "B"), atB);
	assert.equal(m.arrivedAt(steps, "A"), steps);
	assert.deepEqual(m.queueStep(atB, "A", "older"), { at: "A", from: null, directions: ["older"] });
	// Another message opened meanwhile (a click in the list) drops the queue, and a press there starts afresh.
	assert.equal(m.liveSteps(steps, "C"), null);
	assert.deepEqual(m.queueStep(steps, "C", "newer"), { at: "C", from: null, directions: ["newer"] });
	// A step taken from another message than the queue waits at changes nothing; the end of the list empties it.
	assert.equal(m.takeStep(steps, "A", "Z"), steps);
	assert.equal(m.takeStep(steps, "B", null), null);
	// Holding a key down queues a few presses (five), not hundreds.
	let held = null;
	for (let press = 0; press < 40; press++) held = m.queueStep(held, "A", "older");
	assert.equal(held.directions.length, 5);
});

test("no neighbour statement comes near D1's 100 bound values, in any folder, account view or scope", async (t) => {
	// The conversation-view unread statement used to repeat the folder's condition at every use, which in Sent within
	// an account view, with opened ids, came to 96 values. Each statement now names the folder's rows once.
	const { database, get } = await fixture(t);
	const { traced, statements } = recordStatements(database);
	globalThis.__kiteNodeEnv = { DB: traced, KITE_RUNTIME: "node" };
	database.db.exec(`
		INSERT INTO external_accounts (id, user_id, mailbox_id, label, address, preset, imap_host, imap_port, imap_security, username, created_at, updated_at)
			VALUES ('acct', 'owner', 'home', 'Demo Gmail', 'me@gmail.com', 'gmail', 'imap.gmail.com', 993, 'tls', 'me@gmail.com', 1, 1);
	`);
	const future = Math.floor(Date.now() / 1000) + 86_400;
	const folders = {
		inbox: "'inbound', 'received', 0, NULL",
		starred: "'inbound', 'received', 1, NULL",
		snoozed: `'inbound', 'received', 0, ${future}`,
		sent: "'outbound', 'sent', 0, NULL",
		archived: "'inbound', 'archived', 0, NULL",
		spam: "'inbound', 'spam', 0, NULL",
		trash: "'inbound', 'trash', 0, NULL",
		screener: "'inbound', 'screening', 0, NULL",
	};
	for (const [folder, values] of Object.entries(folders))
		for (const [index, mailbox] of ["home", "home", "work", "home"].entries())
			database.db.exec(`
				INSERT INTO messages (id, user_id, mailbox_id, thread_id, direction, status, starred, snoozed_until, from_addr, to_addr, subject, read, created_at, external_account_id)
				VALUES ('${folder}-${index}', 'owner', '${mailbox}', ${index % 2 ? `'${folder}-thread'` : "NULL"}, ${values},
					'me@gmail.com', 'sam@partner.test', 'Subject', ${index % 2}, ${index + 1}, ${mailbox === "home" ? "'acct'" : "NULL"})`);
	const someOpened = Array.from(
		{ length: m.NAVIGATION_OPENED_LIMIT },
		(_, index) => `msg_${String(index).padStart(64, "0")}`,
	);
	let largest = { values: 0 };
	for (const folder of Object.keys(folders))
		for (const grouped of [false, true])
			for (const scope of ["", "&mailboxId=home", "&mailboxIds=home,work"])
				for (const via of ["", "&via=me%40gmail.com"])
					for (const messageId of [`${folder}-0`, `${folder}-1`, `${folder}-3`])
						for (const opened of [new Set(), new Set([...someOpened.slice(2), `${folder}-0`, `${folder}-3`])]) {
							statements.length = 0;
							const query = { folder, grouped, opened, messageId, scope: `${scope}${via}` };
							assert.equal((await get(m.navigate, path(query))).status, 200);
							for (const { sql, params } of statements)
								if (params.length > largest.values)
									largest = { values: params.length, folder, grouped, scope, via, messageId, opened: opened.size, sql };
						}
	assert.ok(largest.values > 0);
	assert.ok(
		largest.values <= 40,
		`${largest.values} bound values: ${JSON.stringify({ ...largest, sql: largest.sql.replace(/\s+/g, " ").slice(0, 300) })}`,
	);
});

// Last in this file: the lookup remembers for the isolate (here, the test process) that the index is missing.
test("an install whose schema lacks the conversation index (before migration 0047) still gets its neighbours", async (t) => {
	const { database, get } = await fixture(t);
	const rows = seedMessages(database, 5, 60);
	database.db.exec("DROP INDEX messages_mailbox_thread_key_idx");
	for (const grouped of [true, false])
		for (const messageId of rows.slice(0, 12).map((row) => row.id)) {
			const query = { folder: "inbox", grouped, opened: new Set(), messageId };
			const answer = await get(m.navigate, path(query));
			assert.equal(answer.status, 200);
			assert.deepEqual({ ...answer.body, openUnread: answer.openUnread }, expectedNeighbours(rows, query));
			const place = await get(m.navigate, `${path(query)}&count=1`);
			assert.deepEqual({ ...place.body, openUnread: place.openUnread }, expectedPosition(rows, query));
		}
});
