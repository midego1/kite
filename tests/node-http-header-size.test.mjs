import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { bundleModules, root } from "./support/modules-bundle.mjs";

// The relay Worker's header map of a Gmail message passes Node's 16 KiB default (upstream Mailflare #405).

const { DEFAULT_MAX_HTTP_HEADER_SIZE, resolveMaxHeaderSize } = await bundleModules("kite-http-header-size-", [
	["DEFAULT_MAX_HTTP_HEADER_SIZE, resolveMaxHeaderSize", "server/runtime/http-limits-utils.ts"],
]);

async function statusFor(serverOptions, headerBytes) {
	const server = createServer(serverOptions, (_request, response) => response.end("ok"));
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const { port } = server.address();
		const response = await fetch(`http://127.0.0.1:${port}/api/inbound`, {
			method: "POST",
			headers: { "X-Kite-Headers": "a".repeat(headerBytes) },
			body: "x",
		});
		return response.status;
	} finally {
		server.close();
	}
}

test("a relay header map past Node's 16 KiB default is accepted", async () => {
	assert.equal(await statusFor({}, 20 * 1024), 431, "Node's default refuses it");
	const options = { maxHeaderSize: resolveMaxHeaderSize(undefined) };
	assert.equal(await statusFor(options, 20 * 1024), 200);
	assert.equal(await statusFor(options, 48 * 1024), 200);
});

test("MAX_HTTP_HEADER_SIZE overrides the default and ignores unusable values", () => {
	assert.equal(resolveMaxHeaderSize(undefined), DEFAULT_MAX_HTTP_HEADER_SIZE);
	assert.equal(resolveMaxHeaderSize("131072"), 131072);
	for (const value of ["", "abc", "1024", "-1", "65536.5"]) {
		assert.equal(resolveMaxHeaderSize(value), DEFAULT_MAX_HTTP_HEADER_SIZE, `value ${JSON.stringify(value)}`);
	}
});

test("the self-hosted server passes the limit to createServer", () => {
	const source = readFileSync(join(root, "server/index.ts"), "utf8");
	assert.match(
		source,
		/createServer\(\s*\{\s*maxHeaderSize: resolveMaxHeaderSize\(process\.env\.MAX_HTTP_HEADER_SIZE\)/,
	);
});
