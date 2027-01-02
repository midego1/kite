import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import test from "node:test";
import { startServer } from "./support/self-hosted-server.mjs";

// Requests to the self-hosted server: one that fails gets an error, and the next one is answered.

/** What the server sends back for one request, written as it stands. */
async function ask({ port }, address, method = "GET") {
	const socket = connect(port, "127.0.0.1");
	let text = "";
	socket.on("data", (data) => (text += data));
	socket.on("error", () => {});
	const end = once(socket, "close", { signal: AbortSignal.timeout(5_000) });
	socket.write(`${method} ${address} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
	await end;
	return text;
}

/** The server runs, answers the next request, and a connection that was open before still works. */
async function assertServerGoesOn({ child, origin, output }, socket) {
	assert.equal(child.exitCode, null, output.text);
	assert.equal((await fetch(origin)).status, 204);
	const answer = once(socket, "message", { signal: AbortSignal.timeout(5_000) });
	socket.send("ping");
	assert.equal(String((await answer)[0]), "pong");
}

/** The fields of the log lines of one event. */
const logged = ({ output }, event) =>
	output.text
		.split("\n")
		.filter((line) => line.includes(`"${event}"`))
		.map((line) => JSON.parse(line).fields);

test("an address that cannot be read gets an error and nothing else happens", { timeout: 60_000 }, async (t) => {
	const server = await startServer(t);
	const other = await server.open();
	for (const method of ["GET", "POST", "HEAD"]) {
		const answer = await ask(server, "http://[", method);
		assert.match(answer, /^HTTP\/1\.1 400 /);
		assert.match(answer, /content-type: text\/plain/i);
		assert.equal(answer.endsWith("This address cannot be read.\n"), method !== "HEAD");
		await assertServerGoesOn(server, other);
	}
	const lines = logged(server, "http.address_unreadable");
	assert.equal(lines.length, 1, "logged once a minute");
	assert.deepEqual(Object.keys(lines[0]), ["error", "skipped"]);
	assert.ok(!server.output.text.includes("http://["), "without the address");
});

test("a page that fails gets an error, and the next request is answered", { timeout: 60_000 }, async (t) => {
	const server = await startServer(t);
	const other = await server.open();
	// A page, and an address that is not a page.
	const traces = [];
	for (const address of ["/api/fail", "/fail"]) {
		const answer = await ask(server, address);
		traces.push(/^traceparent: 00-([0-9a-f]{32})-/im.exec(answer)?.[1]);
		assert.match(answer, /^HTTP\/1\.1 500 /);
		assert.ok(answer.endsWith("Something went wrong. Try again.\n"));
		assert.doesNotMatch(answer, /set-cookie|content-length: 1000/i, "nothing of the answer that failed");
		await assertServerGoesOn(server, other);
	}
	// An answer that had begun is broken off, so nobody takes the half for the whole.
	const half = await ask(server, "/fail-halfway");
	assert.match(half, /^HTTP\/1\.1 200 /);
	assert.ok(half.endsWith("half"));
	await assertServerGoesOn(server, other);
	const lines = logged(server, "http.request_failed");
	assert.equal(lines.length, 1, "logged once a minute");
	assert.ok(traces[0], "an API answer keeps its trace");
	assert.deepEqual([lines[0].traceId, traces[1]], [traces[0], undefined]);
});
