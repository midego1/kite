import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = makeBundleDirectory("kite-realtime-module-notice-");
after(() => rmSync(outDir, { recursive: true, force: true }));

// The Durable Object base class only stores ctx and env; the hub's own fetch is what is under test.
const workersStub = join(outDir, "cloudflare-workers-stub.mjs");
writeFileSync(
	workersStub,
	"export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\n",
);

async function load(entry, name) {
	const outfile = join(outDir, `${name}.mjs`);
	await build({
		entryPoints: [join(root, entry)],
		outfile,
		bundle: true,
		sourcemap: "inline",
		platform: "node",
		format: "esm",
		target: "node22",
		logLevel: "silent",
		alias: { "@": join(root, "src"), "cloudflare:workers": workersStub },
		external: ["react", "react-dom", "next", "next/*", "better-sqlite3", "ws"],
	});
	return import(pathToFileURL(outfile).href);
}

const { parseModuleNoticeEvent, MODULE_NOTICE_EVENT } = await load(
	"src/hooks/message-realtime-utils.ts",
	"message-realtime-utils",
);
const { notifyUsersOfNewMessage } = await load("src/lib/realtime/utils.ts", "realtime-utils");
const { RealtimeHubRegistry } = await load("server/runtime/realtime.ts", "node-realtime");
globalThis.WebSocketRequestResponsePair ??= class {
	constructor(request, response) {
		this.request = request;
		this.response = response;
	}
};
const { RealtimeHub } = await load("src/lib/realtime/hub.ts", "realtime-hub");

const NOTICE = {
	type: "module_notice",
	moduleId: "finance",
	notice: "renewal_due",
	title: "Streamly renews in 3 days ($17.99)",
	body: null,
	href: "/finance?subscription=sub-1",
};

function fakeSocket(attachment = null) {
	const sent = [];
	const closed = [];
	return {
		sent,
		closed,
		send: (message) => sent.push(message),
		on: () => undefined,
		close: (code, reason) => closed.push([code, reason]),
		deserializeAttachment: () => attachment,
	};
}

/** A database whose only answer is the live session keys of one user; the rest of the hub never reads it here. */
function sessionsDatabase(liveKeys) {
	const asked = [];
	return {
		asked,
		prepare: (sql) => ({
			bind: (...values) => ({
				all: async () => {
					asked.push([sql, values]);
					return { results: [...liveKeys].map((key) => ({ key })) };
				},
			}),
		}),
	};
}

test("the module notice event name is kite:module-notice", () => {
	assert.equal(MODULE_NOTICE_EVENT, "kite:module-notice");
});

test("parseModuleNoticeEvent keeps a well-formed notice", () => {
	assert.deepEqual(parseModuleNoticeEvent(JSON.stringify(NOTICE)), NOTICE);
	assert.deepEqual(parseModuleNoticeEvent(JSON.stringify({ ...NOTICE, body: "Plan Pro", href: undefined })), {
		...NOTICE,
		body: "Plan Pro",
		href: null,
	});
});

test("parseModuleNoticeEvent rejects other payloads, missing fields and links off this site", () => {
	assert.equal(parseModuleNoticeEvent("not json"), null);
	assert.equal(parseModuleNoticeEvent("null"), null);
	assert.equal(parseModuleNoticeEvent(JSON.stringify({ ...NOTICE, type: "new_message" })), null);
	assert.equal(parseModuleNoticeEvent(JSON.stringify({ ...NOTICE, moduleId: 3 })), null);
	assert.equal(parseModuleNoticeEvent(JSON.stringify({ ...NOTICE, notice: "" })), null);
	assert.equal(parseModuleNoticeEvent(JSON.stringify({ ...NOTICE, title: "" })), null);
	assert.equal(parseModuleNoticeEvent(JSON.stringify({ ...NOTICE, title: 5 })), null);
	for (const href of ["https://example.com/x", "//example.com", "/\\example.com", "javascript:alert(1)"])
		assert.equal(parseModuleNoticeEvent(JSON.stringify({ ...NOTICE, href })), null, href);
	assert.deepEqual(parseModuleNoticeEvent(JSON.stringify({ ...NOTICE, body: 7 })), { ...NOTICE, body: null });
});

test("the Node hub delivers a module notice to every open socket of the user only", async () => {
	const registry = new RealtimeHubRegistry();
	registry.bindEnv({ DB: sessionsDatabase(["session-1", "session-2"]) });
	const [first, second, other] = [fakeSocket(), fakeSocket(), fakeSocket()];
	registry.attach("owner", first, { kind: "session", key: "session-1", scopes: [] });
	registry.attach("owner", second, { kind: "session", key: "session-2", scopes: [] });
	registry.attach("someone-else", other, { kind: "session", key: "session-3", scopes: [] });
	await notifyUsersOfNewMessage({ REALTIME: registry.namespace() }, ["owner"], NOTICE);
	for (const socket of [first, second]) {
		assert.equal(socket.sent.length, 1);
		assert.deepEqual(parseModuleNoticeEvent(socket.sent[0]), NOTICE);
	}
	assert.deepEqual(other.sent, []);
});

test("the Durable Object hub delivers a module notice to its sockets", async () => {
	const sockets = [
		fakeSocket({ userId: "owner", sessionKey: "session-1" }),
		fakeSocket({ userId: "owner", sessionKey: "session-2" }),
	];
	const env = { DB: sessionsDatabase(["session-1", "session-2"]) };
	const ctx = { getWebSockets: () => sockets, setWebSocketAutoResponse: () => undefined };
	const hubs = new Map();
	// A Durable Object stub's fetch takes fetch() arguments and hands the object a Request.
	const namespace = {
		getByName(userId) {
			if (!hubs.has(userId)) hubs.set(userId, new RealtimeHub(ctx, env));
			const hub = hubs.get(userId);
			return { fetch: (input, init) => hub.fetch(new Request(input, init)) };
		},
	};
	await notifyUsersOfNewMessage({ REALTIME: namespace }, ["owner"], NOTICE);
	assert.deepEqual([...hubs.keys()], ["owner"]);
	for (const socket of sockets) assert.deepEqual(parseModuleNoticeEvent(socket.sent[0]), NOTICE);
});

// A socket is bound to the session that opened it (adapted from Mailflare 19b8b198, GHSA-cjvr-ggfh-vgm5).
test("the Node hub closes a socket whose session ended instead of sending to it", async () => {
	const registry = new RealtimeHubRegistry();
	const database = sessionsDatabase(["session-1"]);
	registry.bindEnv({ DB: database });
	const [live, signedOut] = [fakeSocket(), fakeSocket()];
	registry.attach("owner", live, { kind: "session", key: "session-1", scopes: [] });
	registry.attach("owner", signedOut, { kind: "session", key: "session-2", scopes: [] });
	await notifyUsersOfNewMessage({ REALTIME: registry.namespace() }, ["owner"], NOTICE);
	assert.equal(live.sent.length, 1);
	assert.deepEqual(signedOut.sent, []);
	assert.deepEqual(signedOut.closed, [[1008, "Session ended"]]);
	assert.deepEqual(database.asked[0][1][0], "owner");
	assert.match(database.asked[0][0], /u\.disabled = 0/);
});

test("the Durable Object hub closes sockets of an ended session, and those from before the binding", async () => {
	const live = fakeSocket({ userId: "owner", sessionKey: "session-1" });
	const ended = fakeSocket({ userId: "owner", sessionKey: "session-2" });
	const unbound = fakeSocket({ userId: "owner" });
	const env = { DB: sessionsDatabase(["session-1"]) };
	const ctx = { getWebSockets: () => [live, ended, unbound], setWebSocketAutoResponse: () => undefined };
	const hub = new RealtimeHub(ctx, env);
	await notifyUsersOfNewMessage(
		{ REALTIME: { getByName: () => ({ fetch: (input, init) => hub.fetch(new Request(input, init)) }) } },
		["owner"],
		NOTICE,
	);
	assert.equal(live.sent.length, 1);
	for (const socket of [ended, unbound]) {
		assert.deepEqual(socket.sent, []);
		assert.deepEqual(socket.closed, [[1008, "Session ended"]]);
	}
});

test("a revision ping on an ended session closes the socket without an answer", async () => {
	const ended = fakeSocket({ userId: "owner", sessionKey: "session-2" });
	const hub = new RealtimeHub(
		{ getWebSockets: () => [ended], setWebSocketAutoResponse: () => undefined },
		{ DB: sessionsDatabase([]) },
	);
	await hub.webSocketMessage(ended, JSON.stringify({ type: "ping", revision: null }));
	assert.deepEqual(ended.sent, []);
	assert.deepEqual(ended.closed, [[1008, "Session ended"]]);
});

test("the hub refuses a connection without a session key", async () => {
	const hub = new RealtimeHub(
		{ getWebSockets: () => [], setWebSocketAutoResponse: () => undefined, acceptWebSocket: () => undefined },
		{},
	);
	globalThis.WebSocketPair ??= class {
		constructor() {
			return [fakeSocket(), fakeSocket()];
		}
	};
	const response = await hub.fetch(
		new Request("https://kite-realtime/connect", {
			headers: { Upgrade: "websocket", "X-Kite-Realtime-User": "owner" },
		}),
	);
	assert.equal(response.status, 401);
});
