import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import bcrypt from "bcryptjs";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

// B3 of the macOS plan: the realtime socket takes app tokens, and the JMAP event stream follows the hub.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDir = join(root, "drizzle/migrations");
const bundleDirectory = makeBundleDirectory("kite-app-realtime-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));
// The Durable Object base class only stores ctx and env; the self-hosted runtime has no workerd env.
const workersStub = join(bundleDirectory, "cloudflare-workers-stub.mjs");
writeFileSync(
	workersStub,
	"export const env = undefined;\nexport class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n",
);
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { RealtimeHubRegistry } from "./server/runtime/realtime.ts";
			export { RealtimeHub } from "./src/lib/realtime/hub.ts";
			export * from "./src/lib/realtime/hub-utils.ts";
			export { authorizeRealtimeConnect } from "./src/lib/realtime/connect.ts";
			export { subscribeToHub } from "./src/lib/realtime/subscribe.ts";
			export { handleJmapRequest } from "./src/lib/jmap/handler.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export * from "./src/lib/mcp/oauth/utils.ts";
			export * from "./src/lib/mcp/oauth/service.ts";
		`,
		resolveDir: root,
		sourcefile: "app-realtime-entry.ts",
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
		"cloudflare:workers": workersStub,
	},
	logLevel: "silent",
});
globalThis.WebSocketRequestResponsePair ??= class {
	constructor(request, response) {
		this.request = request;
		this.response = response;
	}
};
const m = await import(pathToFileURL(join(bundleDirectory, "entry.mjs")).href);

const ISSUER = "https://kite.test";
const APP = `${ISSUER}/app`;
const REDIRECT = "net.midego.kite:/oauth";
// RFC 7636 Appendix B.
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const KEY = "ep_realtimekey1";

async function fixture(t, { hub = true } = {}) {
	const database = new m.SqliteDatabase(":memory:");
	await m.applyMigrations(database, migrationsDir);
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, created_at) VALUES ('user-1', 'owner@example.com', 'hash', 'Owner', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('domain-1', 'user-1', 'example.com', 'zone-1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mailbox-1', 'user-1', 'domain-1', 'owner', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, read, created_at) VALUES
			('message-1', 'user-1', 'mailbox-1', 'inbound', 'sam@sender.test', 'owner@example.com', 'Hello', 'Hi', 'received', 0, 1);
	`);
	database.db
		.prepare(
			"INSERT INTO api_keys (id, user_id, name, prefix, key_hash, scopes, created_at) VALUES ('key-1', 'user-1', 'Key', ?, ?, '[\"jmap\"]', 1)",
		)
		.run(KEY.slice(0, 12), bcrypt.hashSync(KEY, 4));
	const registry = new m.RealtimeHubRegistry();
	const env = {
		DB: database,
		BUCKET: { get: async () => null, put: async () => {}, delete: async () => {}, head: async () => null },
		KITE_RUNTIME: "node",
		APP_URL: ISSUER,
		...(hub ? { REALTIME: registry.namespace() } : {}),
	};
	registry.bindEnv(env);
	globalThis.__kiteNodeEnv = env;
	t.after(() => {
		registry.stop();
		database.db.close();
	});
	return { database, env, registry };
}

async function signIn(env, scopes = ["mail:read"]) {
	const now = new Date();
	const client = await m.registerClient(env, { name: "Kite for Mac", redirectUris: [REDIRECT] }, now);
	const code = await m.createAuthorizationCode(
		env,
		{
			clientId: client.id,
			userId: "user-1",
			redirectUri: REDIRECT,
			redirectUriSent: true,
			codeChallenge: CHALLENGE,
			resource: APP,
			scopes,
			mailboxIds: [],
		},
		now,
	);
	const tokens = await m.exchangeAuthorizationCode(
		env,
		{ clientId: client.id, code, redirectUri: REDIRECT, codeVerifier: VERIFIER, resource: APP },
		now,
	);
	return { client, tokens, revoke: () => m.revokeToken(env, tokens.refresh_token, client.id) };
}

const newMail = (database, id) =>
	database.db.exec(
		`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, read, created_at) VALUES ('${id}', 'user-1', 'mailbox-1', 'inbound', 'sam@sender.test', 'owner@example.com', 'More', 'Hi', 'received', 0, 2)`,
	);

/** A subscription to the user's hub that records what it gets. */
function recorder() {
	const messages = [];
	const state = { closed: false };
	return {
		messages,
		state,
		handlers: { message: (text) => messages.push(JSON.parse(text)), closed: () => (state.closed = true) },
	};
}

/** A JMAP event stream; `next` reads the next event, or null once it closed, waiting at most `wait` ms of real time. */
async function eventStream(t, env, authorization, ping = 30) {
	const response = await m.handleJmapRequest(
		new Request(`${ISSUER}/jmap/eventsource?ping=${ping}`, { headers: { Authorization: authorization } }),
		env,
	);
	assert.equal(response.status, 200);
	const reader = response.body.getReader();
	t.after(() => reader.cancel().catch(() => undefined));
	const decoder = new TextDecoder();
	return {
		reader,
		next: async (wait = 2_000) => {
			let timer;
			const quiet = new Promise((resolve) => {
				timer = setTimeout(() => resolve("nothing"), wait);
			});
			const read = reader.read().then(({ done, value }) => (done ? null : decoder.decode(value)));
			try {
				return await Promise.race([read, quiet]);
			} finally {
				clearTimeout(timer);
			}
		},
	};
}

/** Waits for the in-process work a hub event starts (a state read) to settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("deliversTo: a browser gets everything, an app what its scopes cover, a JMAP stream mail only", () => {
	const session = { kind: "session", key: "s", scopes: [] };
	const mailOnly = { kind: "app", key: "a", scopes: ["mail:read"] };
	const everything = { kind: "app", key: "a", scopes: ["mail:read", "calendar:read", "drive:read"] };
	const stream = { kind: "key", key: "k", scopes: [] };
	const mail = { type: "new_message" };
	const notice = (moduleId) => ({ type: "module_notice", moduleId });
	const changed = (moduleId) => ({ type: "module_changed", moduleId });

	for (const payload of [mail, notice("finance"), notice("calendar"), changed("drive")])
		assert.equal(m.deliversTo(payload, session), true);
	assert.equal(m.deliversTo(mail, mailOnly), true);
	assert.equal(m.deliversTo(mail, { ...mailOnly, scopes: [] }), false);
	assert.equal(m.deliversTo(notice("connected_accounts"), mailOnly), true);
	assert.equal(m.deliversTo(changed("calendar"), mailOnly), false);
	assert.equal(m.deliversTo(changed("calendar"), everything), true);
	assert.equal(m.deliversTo(changed("drive"), everything), true);
	assert.equal(m.deliversTo(notice("finance"), everything), false, "a module no app scope covers reaches no app");
	assert.equal(m.deliversTo(mail, stream), true);
	assert.equal(m.deliversTo({ type: "revision", revision: "r", changed: true }, stream), true);
	assert.equal(m.deliversTo(notice("connected_accounts"), stream), false);
	assert.equal(m.deliversTo(changed("calendar"), stream), false);

	// Suggestions: core kinds read mail, Calendar's invitation needs the calendar too, other modules' kinds reach no app.
	const suggestion = (kind) => ({ type: "agent_suggestion", mailboxId: "m", messageId: "x", suggestionId: "s", kind });
	for (const kind of ["reply", "summary", "phishing"]) {
		assert.equal(m.deliversTo(suggestion(kind), mailOnly), true, kind);
		assert.equal(m.deliversTo(suggestion(kind), stream), true, kind);
	}
	assert.equal(m.deliversTo(suggestion("calendar_invite"), mailOnly), false);
	assert.equal(m.deliversTo(suggestion("calendar_invite"), everything), true);
	assert.equal(m.deliversTo(suggestion("calendar_invite"), stream), false);
	for (const credential of [everything, stream])
		assert.equal(m.deliversTo(suggestion("subscription"), credential), false);
	assert.equal(m.deliversTo(suggestion("subscription"), session), true);
});

test("the hub's connect headers round-trip, refuse an unknown kind and read sockets from before app tokens", () => {
	const headers = new Headers({ "X-Kite-Realtime-Kind": "admin" });
	m.setRealtimeHeaders(headers, "user-1", { kind: "app", key: "hash", scopes: ["mail:read", "drive:read"] });
	assert.deepEqual(m.readRealtimeHeaders(headers), {
		userId: "user-1",
		key: "hash",
		kind: "app",
		scopes: ["mail:read", "drive:read"],
	});
	headers.set("X-Kite-Realtime-Kind", "admin");
	assert.equal(m.readRealtimeHeaders(headers), null);
	headers.delete("X-Kite-Realtime-Kind");
	assert.equal(m.readRealtimeHeaders(headers).kind, "session", "a request without a kind is a browser's");
	assert.equal(m.readRealtimeHeaders(new Headers({ "X-Kite-Realtime-User": "user-1" })), null);

	assert.deepEqual(m.parseRealtimeAttachment({ userId: "user-1", sessionKey: "old" }), {
		userId: "user-1",
		kind: "session",
		key: "old",
		scopes: [],
	});
	assert.equal(m.parseRealtimeAttachment({ userId: "user-1" }), null);
	assert.equal(m.parseRealtimeAttachment(null), null);
	assert.equal(m.credentialId({ kind: "app", key: "x" }), "app:x");
	assert.equal(m.wakesStream('{"type":"new_message"}'), true);
	assert.equal(m.wakesStream('{"type":"revision","changed":false}'), false);
	assert.equal(m.wakesStream('{"type":"revision","changed":true}'), true);
	assert.equal(m.wakesStream('{"type":"module_notice","moduleId":"finance"}'), false);
	assert.equal(m.wakesStream("pong"), false);
});

test("/api/realtime takes an app token as Bearer with mail:read, and a browser only with its cookie from this site", async (t) => {
	const { env, database } = await fixture(t);
	const url = `${ISSUER}/api/realtime`;
	const { tokens } = await signIn(env, ["mail:read", "calendar:read"]);

	const app = await m.authorizeRealtimeConnect(
		env,
		new Request(url, { headers: { Authorization: `Bearer ${tokens.access_token}`, Origin: "https://evil.test" } }),
	);
	assert.equal(app.ok, true, "a bearer token is no ambient credential: no origin check");
	assert.equal(app.userId, "user-1");
	assert.equal(app.credential.kind, "app");
	assert.equal(app.credential.key, await m.hashOAuthToken(tokens.access_token));
	assert.deepEqual(app.credential.scopes, ["mail:read", "calendar:read"]);

	const wrong = await m.authorizeRealtimeConnect(
		env,
		new Request(url, { headers: { Authorization: "Bearer kite_at_not-a-token" } }),
	);
	assert.equal(wrong.ok, false);
	assert.equal(wrong.status, 401);
	assert.match(
		wrong.headers["WWW-Authenticate"],
		/resource_metadata="https:\/\/kite\.test\/\.well-known\/oauth-protected-resource\/app"/,
	);

	database.db.exec(`UPDATE api_keys SET scopes = '["calendar:read"]' WHERE kind = 'oauth'`);
	const narrowed = await m.authorizeRealtimeConnect(
		env,
		new Request(url, { headers: { Authorization: `Bearer ${tokens.access_token}` } }),
	);
	assert.deepEqual([narrowed.ok, narrowed.status], [false, 401], "a grant without mail:read is no app grant at all");

	const token = await m.createSession(env, "user-1");
	const cookie = `ep_session=${token}`;
	const browser = await m.authorizeRealtimeConnect(
		env,
		new Request(url, { headers: { Cookie: cookie, Origin: ISSUER, Host: "kite.test" } }),
	);
	assert.equal(browser.ok, true);
	assert.equal(browser.credential.kind, "session");
	const foreign = await m.authorizeRealtimeConnect(
		env,
		new Request(url, { headers: { Cookie: cookie, Origin: "https://evil.test", Host: "kite.test" } }),
	);
	assert.deepEqual([foreign.ok, foreign.status], [false, 403]);
	const smuggled = await m.authorizeRealtimeConnect(
		env,
		new Request(url, {
			headers: { Cookie: cookie, Origin: "https://evil.test", Host: "kite.test", Authorization: "Basic eDp5" },
		}),
	);
	assert.deepEqual(
		[smuggled.ok, smuggled.status],
		[false, 403],
		"another Authorization does not lift the origin check",
	);
	const none = await m.authorizeRealtimeConnect(
		env,
		new Request(url, { headers: { Origin: ISSUER, Host: "kite.test" } }),
	);
	assert.deepEqual([none.ok, none.status], [false, 401]);
});

test("the Node hub sends an app what its scopes cover, watches the mail for it and closes it once the token is revoked", async (t) => {
	const { env, database, registry } = await fixture(t);
	const mailOnly = await signIn(env, ["mail:read"]);
	const calendar = await signIn(env, ["mail:read", "calendar:read"]);
	const hub = env.REALTIME.getByName("user-1");
	const subscribe = async (signed) => {
		const record = recorder();
		const credential = { kind: "app", key: await m.hashOAuthToken(signed.tokens.access_token), scopes: [] };
		credential.scopes = signed === mailOnly ? ["mail:read"] : ["mail:read", "calendar:read"];
		const subscription = await m.subscribeToHub(env, "user-1", credential, record.handlers);
		return { ...record, subscription };
	};
	const a = await subscribe(mailOnly);
	const b = await subscribe(calendar);
	const stream = recorder();
	await m.subscribeToHub(env, "user-1", { kind: "key", key: "key-1", scopes: [] }, stream.handlers);
	assert.equal(registry.connections(), 3);

	for (const payload of [
		{ type: "new_message", messageId: "message-9" },
		{ type: "module_changed", moduleId: "calendar" },
		{ type: "module_notice", moduleId: "finance", notice: "renewal_due", title: "Renews", body: null, href: null },
	])
		await hub.fetch("https://kite-realtime/notify", { method: "POST", body: JSON.stringify(payload) });
	assert.deepEqual(
		a.messages.map((message) => message.type),
		["new_message"],
	);
	assert.deepEqual(
		b.messages.map((message) => message.moduleId ?? message.type),
		["new_message", "calendar"],
	);
	assert.deepEqual(
		stream.messages.map((message) => message.type),
		["new_message"],
	);

	// The watch: one look per user pushes revision when the mail changed, and nothing when it did not.
	await settle();
	await registry.watch("user-1");
	assert.equal(a.messages.length, 1, "nothing changed");
	newMail(database, "message-2");
	await registry.watch("user-1");
	assert.equal(a.messages.at(-1).type, "revision");
	assert.equal(a.messages.at(-1).changed, true);
	assert.equal(stream.messages.at(-1).type, "revision");

	// Revoked: the next look closes that app's subscription, and only that one.
	await mailOnly.revoke();
	await registry.watch("user-1");
	assert.equal(a.state.closed, true);
	assert.equal(b.state.closed, false);
	assert.equal(registry.connections(), 2);

	// A deleted key closes the stream's; a disabled account closes them all.
	database.db.exec("DELETE FROM api_keys WHERE id = 'key-1'");
	await registry.watch("user-1");
	assert.equal(stream.state.closed, true);
	database.db.exec("UPDATE users SET disabled = 1 WHERE id = 'user-1'");
	await registry.watch("user-1");
	assert.equal(b.state.closed, true);
	assert.equal(registry.connections(), 0);

	// Leaving is not being closed: the subscriber's own close calls no `closed`.
	database.db.exec("UPDATE users SET disabled = 0 WHERE id = 'user-1'");
	const c = await subscribe(calendar);
	c.subscription.close();
	assert.equal(c.state.closed, false);
	assert.equal(registry.connections(), 0);
});

test("the JMAP event stream follows the hub: new mail and watched changes move it, pings read nothing, revocation ends it", async (t) => {
	const { env, database, registry } = await fixture(t);
	const signed = await signIn(env);
	const prepare = database.prepare.bind(database);
	let reads = 0;
	database.prepare = (sql) => {
		reads++;
		return prepare(sql);
	};
	const stream = await eventStream(t, env, `Bearer ${signed.tokens.access_token}`, 10);
	assert.match(await stream.next(), /^event: state\n/);
	assert.equal(registry.connections(), 1, "subscribed to the user's hub");

	// New mail: the hub's push makes the stream read the state again, once.
	newMail(database, "message-2");
	await registry.notify("user-1", { type: "new_message", messageId: "message-2" });
	assert.match(await stream.next(), /^event: state\n/);

	// A change the hub only sees by watching (a message read elsewhere).
	await settle();
	await registry.watch("user-1");
	database.db.exec("UPDATE messages SET read = 1 WHERE id = 'message-2'");
	await registry.watch("user-1");
	assert.match(await stream.next(), /^event: state\n/);

	// Events that do not concern mail state, and keep-alive pings, read nothing.
	await settle();
	let before = reads;
	await registry.notify("user-1", {
		type: "module_notice",
		moduleId: "finance",
		notice: "x",
		title: "x",
		body: null,
		href: null,
	});
	await settle();
	assert.equal(reads, before + 1, "the hub's own check of the socket's credential, nothing from the stream");
	before = reads;
	assert.match(await stream.next(11_000), /^event: ping\n/);
	assert.equal(reads, before, "no database read for a ping or another module's notice");

	// Revoked: the hub's next look closes the stream.
	await signed.revoke();
	await registry.watch("user-1");
	assert.equal(await stream.next(), null);
	assert.equal(registry.connections(), 0);
});

test("a JMAP event stream on an API key follows the hub and ends when the key is deleted; a cancelled one leaves it", async (t) => {
	const { env, database, registry } = await fixture(t);
	const stream = await eventStream(t, env, `Bearer ${KEY}`);
	assert.match(await stream.next(), /^event: state\n/);
	newMail(database, "message-2");
	await registry.notify("user-1", { type: "new_message", messageId: "message-2" });
	assert.match(await stream.next(), /^event: state\n/);
	database.db.exec("DELETE FROM api_keys WHERE id = 'key-1'");
	await registry.watch("user-1");
	assert.equal(await stream.next(), null);

	database.db.exec(
		`INSERT INTO api_keys (id, user_id, name, prefix, key_hash, scopes, created_at) VALUES ('key-1', 'user-1', 'Key', '${KEY.slice(0, 12)}', '${bcrypt.hashSync(KEY, 4)}', '["jmap"]', 1)`,
	);
	const again = await eventStream(t, env, `Bearer ${KEY}`);
	assert.match(await again.next(), /^event: state\n/);
	assert.equal(registry.connections(), 1);
	await again.reader.cancel();
	assert.equal(registry.connections(), 0, "the client went away: the stream left the hub");
});

test("a stream whose first read fails ends and leaves the hub, and a close that throws does not keep other sockets open", async (t) => {
	const { env, database, registry } = await fixture(t);
	const signed = await signIn(env);
	const prepare = database.prepare.bind(database);
	let failStates = true;
	database.prepare = (sql) => {
		if (failStates && /mail_change_state|jmap_mailbox_revisions/i.test(sql))
			throw new Error("D1_ERROR: state read failed");
		return prepare(sql);
	};
	const stream = await eventStream(t, env, `Bearer ${signed.tokens.access_token}`);
	assert.equal(await stream.next(), null, "the failed first read ended the stream");
	assert.equal(registry.connections(), 0, "and its subscription");
	failStates = false;

	// A socket whose close throws, beside one that closes normally, both of an ended credential.
	const socket = (close) => ({
		send: () => undefined,
		close,
		on: (event, listener) => (event === "close" ? (socket.onClose = listener) : undefined),
	});
	const closed = [];
	const throwing = socket(() => {
		throw new TypeError("Invalid state: Controller is already closed");
	});
	const normal = socket((code) => closed.push(code));
	const credential = { kind: "app", key: await m.hashOAuthToken(signed.tokens.access_token), scopes: ["mail:read"] };
	registry.attach("user-1", throwing, credential);
	registry.attach("user-1", normal, credential);
	await signed.revoke();
	await registry.watch("user-1");
	assert.deepEqual(closed, [1008], "the second socket was closed although the first close threw");
});

test("the Durable Object hub watches while an app is connected and closes it within one look of a revocation", async (t) => {
	const { env, database } = await fixture(t, { hub: false });
	const signed = await signIn(env);
	const storage = new Map();
	const alarms = [];
	const sockets = [];
	const ctx = {
		getWebSockets: () => sockets,
		setWebSocketAutoResponse: () => undefined,
		acceptWebSocket: (socket) => sockets.push(socket),
		storage: {
			get: async (key) => storage.get(key),
			put: async (key, value) => void storage.set(key, value),
			delete: async (key) => void storage.delete(key),
			getAlarm: async () => alarms.at(-1) ?? null,
			setAlarm: async (at) => void alarms.push(at),
		},
	};
	const socket = () => {
		let attachment = null;
		const sent = [];
		const closed = [];
		return {
			sent,
			closed,
			send: (text) => sent.push(JSON.parse(text)),
			close: (code) => closed.push(code),
			serializeAttachment: (value) => (attachment = structuredClone(value)),
			deserializeAttachment: () => attachment,
		};
	};
	const previousPair = globalThis.WebSocketPair;
	globalThis.WebSocketPair = class {
		constructor() {
			return [socket(), socket()];
		}
	};
	// Node's Response refuses 101; workerd's takes it with the client end of the pair.
	const NodeResponse = globalThis.Response;
	globalThis.Response = class extends NodeResponse {
		constructor(body, init) {
			super(body, init?.status === 101 ? { ...init, status: 200 } : init);
			if (init?.status === 101) this.webSocket = init.webSocket;
		}
	};
	t.after(() => {
		globalThis.WebSocketPair = previousPair;
		globalThis.Response = NodeResponse;
	});
	const hub = new m.RealtimeHub(ctx, env);
	const connect = (credential) => {
		const headers = new Headers({ Upgrade: "websocket" });
		m.setRealtimeHeaders(headers, "user-1", credential);
		return hub.fetch(new Request("https://kite-realtime/connect", { headers }));
	};

	// A browser tab starts no watch (and its session is not one this database knows, so the first look closes it).
	await connect({ kind: "session", key: "ended-session", scopes: [] });
	assert.equal(alarms.length, 0);

	const key = await m.hashOAuthToken(signed.tokens.access_token);
	await connect({ kind: "app", key, scopes: ["mail:read"] });
	assert.equal(alarms.length, 1, "an app starts the watch");
	assert.ok(alarms[0] >= Date.now() + m.REALTIME_WATCH_MS - 1_000);
	assert.ok(storage.has("watchedRevision"));
	await connect({ kind: "app", key, scopes: ["mail:read"] });
	assert.equal(alarms.length, 1, "one watch per user");
	const app = sockets[1];

	// The alarm: the browser socket with an unknown session is closed, the app gets the changed revision.
	await hub.alarm();
	assert.deepEqual(sockets[0].closed, [1008]);
	assert.equal(app.sent.length, 0, "nothing changed");
	assert.equal(alarms.length, 2);
	newMail(database, "message-2");
	await hub.alarm();
	assert.equal(app.sent.at(-1).type, "revision");
	assert.equal(app.sent.at(-1).changed, true);
	assert.equal(alarms.length, 3);

	// Mail and module events through /notify follow the app's scopes.
	await hub.fetch(
		new Request("https://kite-realtime/notify", {
			method: "POST",
			body: JSON.stringify({ type: "module_changed", moduleId: "drive" }),
		}),
	);
	assert.equal(app.sent.at(-1).type, "revision", "no drive:read, no drive event");

	// A failed database read is logged, closes nothing and still sets the next look: a thrown alarm is retried only a
	// few times, and nothing but a new connection would start the watch again.
	const prepare = database.prepare.bind(database);
	database.prepare = () => {
		throw new Error("D1_ERROR: database is locked");
	};
	const warn = t.mock.method(console, "warn", () => undefined);
	await hub.alarm();
	database.prepare = prepare;
	assert.equal(alarms.length, 4, "the next look is set although this one failed");
	assert.equal(warn.mock.callCount(), 1);
	assert.deepEqual(app.closed, [], "a failed read closes no socket");
	newMail(database, "message-3");
	await hub.alarm();
	assert.equal(app.sent.at(-1).type, "revision", "the look after it works again");
	assert.equal(alarms.length, 5);

	// Revoked: the next alarm closes the app's sockets and, with no app left, stops the watch.
	await signed.revoke();
	await hub.alarm();
	assert.deepEqual(app.closed, [1008]);
	assert.deepEqual(sockets[2].closed, [1008]);
	assert.equal(alarms.length, 5, "no next look");
	assert.equal(storage.has("watchedRevision"), false);
});

test("without a hub the event stream re-checks on a timer of its own: a minute at most, whatever the ping, and never after it ended", async (t) => {
	const { env, database } = await fixture(t, { hub: false });
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
	const prepare = database.prepare.bind(database);
	let tokenLookups = 0;
	database.prepare = (sql) => {
		if (/mcp_oauth_tokens/i.test(sql)) tokenLookups++;
		return prepare(sql);
	};
	const open = async (signed, ping) => {
		const response = await m.handleJmapRequest(
			new Request(`${ISSUER}/jmap/eventsource?ping=${ping}`, {
				headers: { Authorization: `Bearer ${signed.tokens.access_token}` },
			}),
			env,
		);
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		return {
			reader,
			next: async () => ((result) => (result.done ? null : decoder.decode(result.value)))(await reader.read()),
		};
	};
	/** Moves the clock and lets the check it started finish (it reads the database, off the mocked timers). */
	const advance = async (ms) => {
		t.mock.timers.tick(ms);
		const until = performance.now() + 100;
		while (performance.now() < until) await new Promise((resolve) => setImmediate(resolve));
	};

	// A ping of 50 s used to put the check at 100 s (the read after the minute); now it is at 60 s.
	const first = await signIn(env);
	const slow = await open(first, 50);
	assert.match(await slow.next(), /^event: state\n/);
	await first.revoke();
	await advance(50_000);
	assert.match(await slow.next(), /^event: ping\n/);
	const lookups = tokenLookups;
	await advance(10_000);
	assert.equal(tokenLookups, lookups + 1, "the re-check ran at 60 s");
	assert.equal(await slow.next(), null, "and closed the stream then");

	// Cancelled: no read, no re-check, ever after.
	const second = await signIn(env);
	const cancelled = await open(second, 10);
	assert.match(await cancelled.next(), /^event: state\n/);
	await cancelled.reader.cancel();
	const after = tokenLookups;
	await advance(10 * 60_000);
	assert.equal(tokenLookups, after, "both timers were cleared on cancel");
});
