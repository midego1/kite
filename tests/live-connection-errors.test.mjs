import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { build } from "esbuild";
import { WebSocket } from "ws";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { bundleModules } from "./support/modules-bundle.mjs";

// The self-hosted server (server/index.ts, with a stub in place of Next's pages) and its live connections: what
// happens on one of them stays there.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundleDirectory = makeBundleDirectory("kite-live-connection-errors-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));
const serverFile = join(bundleDirectory, "server.mjs");
const nextStub = `export default () => ({
	prepare: async () => {},
	getRequestHandler: () => (request, response) => response.writeHead(204).end(),
});`;
await build({
	entryPoints: [join(root, "server/index.ts")],
	outfile: serverFile,
	bundle: true,
	sourcemap: "inline",
	absWorkingDir: root,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: {
		"next/headers": "next/headers.js",
		"next/server": "next/server.js",
		"cloudflare:workers": "./server/runtime/cloudflare-workers.ts",
	},
	define: { "process.env.KITE_RUNTIME": '"node"' },
	plugins: [
		{
			name: "next-stub",
			setup(builder) {
				builder.onResolve({ filter: /^next$/ }, () => ({ path: "next", namespace: "stub" }));
				builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: nextStub }));
			},
		},
	],
	logLevel: "silent",
});

const SESSION = "live-connection-test-session";

async function freePort() {
	const probe = createServer().listen(0, "127.0.0.1");
	await once(probe, "listening");
	const { port } = probe.address();
	probe.close();
	return port;
}

/** The server on a database of its own with one signed-in account. */
async function startServer(t) {
	const port = await freePort();
	const dataDir = join(bundleDirectory, `data-${port}`);
	mkdirSync(dataDir);
	const child = spawn(process.execPath, [serverFile], {
		cwd: root,
		env: {
			PATH: process.env.PATH,
			NODE_ENV: "production",
			NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE ?? "",
			DATA_DIR: dataDir,
			HOST: "127.0.0.1",
			PORT: String(port),
			SMTP_INBOUND_PORT: "0",
			KITE_TELEMETRY: "0",
			SETUP_TOKEN: "live-connection-test",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	const output = { text: "" };
	for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => (output.text += data));
	const ended = once(child, "exit");
	const sockets = [];
	t.after(async () => {
		// The server waits for open connections before it stops.
		for (const socket of sockets) socket.terminate();
		child.kill("SIGTERM");
		const force = setTimeout(() => child.kill("SIGKILL"), 7_000);
		await ended;
		clearTimeout(force);
	});
	while (!output.text.includes("Kite listening")) {
		assert.equal(child.exitCode, null, output.text);
		await sleep(50);
	}
	const database = new Database(
		join(
			dataDir,
			readdirSync(dataDir).find((name) => /\.(db|sqlite3?)$/.test(name)),
		),
	);
	t.after(() => database.close());
	const now = Math.floor(Date.now() / 1000);
	database.exec(
		"INSERT INTO users (id, email, password_hash, name, created_at) VALUES ('user-1', 'owner@example.com', 'hash', 'Owner', 1)",
	);
	database
		.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('s-1', 'user-1', ?, ?, ?)")
		.run(createHash("sha256").update(SESSION).digest("hex"), now + 3600, now);

	const origin = `http://127.0.0.1:${port}`;
	const open = async () => {
		const socket = new WebSocket(`${origin.replace("http", "ws")}/api/realtime`, {
			headers: { Cookie: `ep_session=${SESSION}`, Origin: origin },
		});
		sockets.push(socket);
		await once(socket, "open");
		return socket;
	};
	return { child, database, open, origin, output, port };
}

/** The server still answers, and `socket` still gets the word about a change. */
async function assertOthersGoOn({ child, database, origin, output }, socket) {
	assert.equal(child.exitCode, null, output.text);
	assert.equal((await fetch(origin)).status, 204);
	const ask = async (revision) => {
		const answer = once(socket, "message", { signal: AbortSignal.timeout(5_000) });
		socket.send(JSON.stringify({ type: "ping", revision }));
		return JSON.parse(String((await answer)[0]));
	};
	const before = await ask(null);
	assert.equal(before.type, "revision");
	const count = database.prepare("SELECT count(*) AS count FROM mailboxes").get().count;
	database.exec(`
		INSERT OR IGNORE INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d-1', 'user-1', 'example.com', 'manual', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('m-${count}', 'user-1', 'd-1', 'box${count}', 1);
	`);
	assert.equal((await ask(before.revision)).changed, true);
}

const closed = (socket) => once(socket, "close", { signal: AbortSignal.timeout(5_000) });

test("an unreadable message ends its own live connection and no other", async (t) => {
	const server = await startServer(t);
	const other = await server.open();
	for (let index = 0; index < 3; index++) {
		const socket = await server.open();
		const end = closed(socket);
		// A frame with reserved bits set, which no client sends.
		socket._socket.write(Buffer.from([0xf1, 0x80, 0, 0, 0, 0]));
		assert.equal((await end)[0], 1002);
	}
	await assertOthersGoOn(server, other);
	const lines = server.output.text.split("\n").filter((line) => line.includes("realtime."));
	assert.equal(lines.length, 1, "one short line, however many connections");
	assert.deepEqual(Object.keys(JSON.parse(lines[0]).fields), ["error", "skipped"]);
	assert.ok(!server.output.text.includes(SESSION));
});

test("a live connection that breaks off while it is being opened does not affect others", async (t) => {
	const server = await startServer(t);
	const other = await server.open();
	const request = (target, origin) =>
		`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nOrigin: ${origin}\r\nCookie: ep_session=none\r\n` +
		"Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n";
	const leave = async (text, wait) => {
		const socket = connect(server.port, "127.0.0.1");
		socket.on("error", () => {});
		await once(socket, "connect");
		await new Promise((resolve) => socket.write(text, resolve));
		if (wait) await sleep(wait);
		socket.resetAndDestroy();
	};
	// At different moments, and for connections the server refuses.
	for (let index = 0; index < 120; index++) await leave(request("/api/realtime", server.origin), index % 4);
	for (let index = 0; index < 20; index++) await leave(request("/api/realtime", "https://other.example"), index % 2);
	for (let index = 0; index < 20; index++) await leave(request("/elsewhere", server.origin), index % 2);
	await sleep(100);
	await assertOthersGoOn(server, other);
});

test("a failed session lookup closes the connection that asked", async (t) => {
	const server = await startServer(t);
	const other = await server.open();
	server.database.exec("ALTER TABLE sessions RENAME TO sessions_away");
	for (let index = 0; index < 3; index++) await assert.rejects(server.open());
	server.database.exec("ALTER TABLE sessions_away RENAME TO sessions");
	await assertOthersGoOn(server, other);
	assert.equal(server.output.text.split("realtime.connect_failed").length, 2, "logged once");
	assert.ok(!/select|token_hash/i.test(server.output.text), "without the query or its values");
});

test("a message from a client has a size limit, with room for thousands of mailboxes", async (t) => {
	const server = await startServer(t);
	const other = await server.open();

	const roomy = await server.open();
	const revision = JSON.stringify(
		Array.from({ length: 3_500 }, (_, index) => [`mbx_${String(index).padStart(21, "x")}`, 1_234_567, "full_access"]),
	);
	const answer = once(roomy, "message", { signal: AbortSignal.timeout(5_000) });
	roomy.send(JSON.stringify({ type: "ping", revision }));
	assert.equal(JSON.parse(String((await answer)[0])).type, "revision");
	assert.equal(roomy.extensions, "", "no compression");

	const large = await server.open();
	const largeEnd = closed(large);
	large.send("x".repeat(256 * 1024 + 1));
	assert.equal((await largeEnd)[0], 1009);

	const pieces = await server.open();
	const piecesEnd = closed(pieces);
	for (let index = 0; index < 65; index++) pieces.send("x", { fin: false });
	assert.equal((await piecesEnd)[0], 1008);

	await assertOthersGoOn(server, other);
});

test("a repeated warning is written once a minute with the number left out", async () => {
	const { createOccasionalWarning } = await bundleModules("kite-live-connection-warning-", [
		["createOccasionalWarning", "server/runtime/live-connections.ts"],
	]);
	const written = [];
	let now = 0;
	const warn = createOccasionalWarning({ warn: (event, fields) => written.push([event, fields.skipped]) }, () => now);
	for (const at of [0, 1_000, 59_999]) {
		now = at;
		warn("one", new Error("x"));
	}
	warn("two", new Error("x"));
	now = 60_000;
	warn("one", new Error("x"));
	assert.deepEqual(written, [
		["one", 0],
		["two", 0],
		["one", 2],
	]);
});
