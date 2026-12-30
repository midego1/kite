import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { root } from "./support/modules-bundle.mjs";

/**
 * POST /api/inbound answers for the relay Worker, signed with INBOUND_WEBHOOK_SECRET. A secret copied from a
 * published example is known to everyone who read the repository, so the route refuses to run with one (503) before
 * it looks at the request, while a real secret still authenticates a correctly signed message.
 */
const bundleDirectory = makeBundleDirectory("kite-inbound-example-secret-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { signInbound } from "./src/lib/email/inbound-signature.mjs";
			export { POST as relayPost } from "./src/app/api/inbound/route.ts";
		`,
		resolveDir: root,
		sourcefile: "inbound-example-secret-entry.ts",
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
	alias: { "next/server": "next/server.js", "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
const { SqliteDatabase, applyMigrations, signInbound, relayPost } = await import(
	pathToFileURL(join(bundleDirectory, "entry.mjs")).href
);

const previousEnv = globalThis.__kiteNodeEnv;
after(() => {
	globalThis.__kiteNodeEnv = previousEnv;
});

// The placeholders ever published (tests/example-secrets.test.mjs keeps the list in step with the source).
const EXAMPLE_PLACEHOLDERS = [
	"a-long-random-string",
	"replace-with-a-long-random-string",
	"replace-with-openssl-rand-hex-32-output",
];

const from = "sender@example.net";
const to = "nobody@mail.example.test";
const raw = new TextEncoder().encode(
	"From: sender@example.net\r\nTo: nobody@mail.example.test\r\nSubject: hi\r\n\r\nhello\r\n",
);

async function signedRequest(secret) {
	const signature = await signInbound(
		secret,
		raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
		from,
		to,
	);
	return new Request("https://kite.test/api/inbound", {
		method: "POST",
		body: raw,
		headers: { "x-kite-from": from, "x-kite-to": to, "x-kite-signature": signature },
	});
}

test("a published placeholder secret is refused, even for a request signed with it", async () => {
	for (const secret of EXAMPLE_PLACEHOLDERS) {
		globalThis.__kiteNodeEnv = { KITE_RUNTIME: "node", INBOUND_WEBHOOK_SECRET: secret };
		const response = await relayPost(await signedRequest(secret));
		assert.equal(response.status, 503, secret);
	}
});

test("a real secret authenticates a signed message and refuses a wrongly signed one", async (t) => {
	const db = new SqliteDatabase(":memory:");
	t.after(() => db.db.close());
	await applyMigrations(db, join(root, "drizzle/migrations"));
	const secret = "f".repeat(64);
	const BUCKET = { get: async () => null };
	globalThis.__kiteNodeEnv = { KITE_RUNTIME: "node", DB: db, BUCKET, INBOUND_WEBHOOK_SECRET: secret };

	const wrong = await relayPost(await signedRequest("e".repeat(64)));
	assert.equal(wrong.status, 401);

	const accepted = await relayPost(await signedRequest(secret));
	assert.equal(accepted.status, 200);
	assert.equal((await accepted.json()).action, "reject", "no mailbox exists for the recipient");
});
