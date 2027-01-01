import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { connect } from "node:net";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { bundleModules } from "./support/modules-bundle.mjs";
import { SESSION, startServer } from "./support/self-hosted-server.mjs";

// Live connections of the self-hosted server: what happens on one of them stays there.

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

test("an unreadable message ends its own live connection and no other", { timeout: 60_000 }, async (t) => {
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

test(
	"a live connection that breaks off while it is being opened does not affect others",
	{ timeout: 60_000 },
	async (t) => {
		const server = await startServer(t);
		const other = await server.open();
		const request = (target, origin) =>
			`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nOrigin: ${origin}\r\nCookie: ep_session=none\r\n` +
			`Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\n\r\n`;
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
	},
);

test("a live connection to an address that cannot be read is closed", { timeout: 60_000 }, async (t) => {
	const server = await startServer(t);
	const other = await server.open();
	for (let index = 0; index < 3; index++) {
		const socket = connect(server.port, "127.0.0.1");
		socket.on("error", () => {});
		const end = once(socket, "close", { signal: AbortSignal.timeout(5_000) });
		socket.write(
			`GET http://[ HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
		);
		await end;
	}
	await assertOthersGoOn(server, other);
	assert.equal(server.output.text.split("realtime.connect_failed").length, 2, "logged once");
});

test("a failed session lookup closes the connection that asked", { timeout: 60_000 }, async (t) => {
	const server = await startServer(t);
	const other = await server.open();
	// A connection that fails in another way does not keep this one out of the log.
	await assert.rejects(server.open("ep_session=%"));
	server.database.exec("ALTER TABLE sessions RENAME TO sessions_away");
	for (let index = 0; index < 3; index++) await assert.rejects(server.open());
	server.database.exec("ALTER TABLE sessions_away RENAME TO sessions");
	await assertOthersGoOn(server, other);
	assert.equal(server.output.text.split("realtime.connect_failed").length, 3, "logged once each");
	assert.ok(!/select|token_hash/i.test(server.output.text), "without the query or its values");
});

test(
	"a message from a client has a size limit, with room for thousands of mailboxes",
	{ timeout: 60_000 },
	async (t) => {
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
	},
);

test("a repeated warning is written once a minute per kind of error, with the number left out", async () => {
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

	// Another type or code is another kind.
	written.length = 0;
	warn("one", new TypeError("x"));
	warn("one", Object.assign(new Error("x"), { code: "SQLITE_BUSY" }));
	warn("one", "x");
	assert.equal(written.length, 3);

	// However many kinds there are, the list ends: the rest of an event counts as one.
	written.length = 0;
	for (let index = 0; index < 1_000; index++) warn("many", Object.assign(new Error("x"), { code: `E${index}` }));
	assert.ok(written.length <= 100, `${written.length} lines`);
});
