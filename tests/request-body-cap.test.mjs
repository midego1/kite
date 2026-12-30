import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { root } from "./support/modules-bundle.mjs";

/**
 * Public inbound routes read their body with a hard cap, before any signature is checked, so an endless or
 * oversized body is never buffered (adapted from Mailflare 28ba9515 and cc78f147, GHSA-fpmw-ppx3-4m3j).
 */
const bundleDirectory = makeBundleDirectory("kite-request-body-cap-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { readRawBody, readJsonBody } from "./src/lib/http/request.ts";
			export { RequestBodyTooLargeError } from "./src/lib/http/errors.ts";
			export { POST as relayPost } from "./src/app/api/inbound/route.ts";
			export { POST as resendPost } from "./src/app/api/inbound/resend/route.ts";
			export { POST as sesPost } from "./src/app/api/inbound/ses/route.ts";
		`,
		resolveDir: root,
		sourcefile: "request-body-cap-entry.ts",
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
const {
	SqliteDatabase,
	applyMigrations,
	readRawBody,
	readJsonBody,
	RequestBodyTooLargeError,
	relayPost,
	resendPost,
	sesPost,
} = await import(pathToFileURL(join(bundleDirectory, "entry.mjs")).href);

const previousEnv = globalThis.__kiteNodeEnv;
after(() => {
	globalThis.__kiteNodeEnv = previousEnv;
});

/** A body that sends `chunk` forever (or `limit` times) and records how much was pulled from it. */
function streamOf(chunk, limit = Infinity) {
	const stats = { pulled: 0, cancelled: false };
	const stream = new ReadableStream(
		{
			pull(controller) {
				if (stats.pulled >= limit) return controller.close();
				stats.pulled += 1;
				controller.enqueue(chunk);
			},
			cancel() {
				stats.cancelled = true;
			},
			// Nothing is pulled ahead of a read, so `pulled` counts what the reader asked for.
		},
		{ highWaterMark: 0 },
	);
	return { stream, stats };
}

const post = (url, body, headers = {}) => new Request(url, { method: "POST", body, headers, duplex: "half" });

test("a body is read up to the cap and cut off as soon as it crosses it", async () => {
	const { stream, stats } = streamOf(new Uint8Array(1024));
	await assert.rejects(readRawBody(post("https://kite.test/x", stream), 10 * 1024), RequestBodyTooLargeError);
	assert.equal(stats.pulled <= 12, true, `pulled ${stats.pulled} chunks`);
	assert.equal(stats.cancelled, true);

	const small = streamOf(new TextEncoder().encode("ab"), 3);
	const body = await readRawBody(post("https://kite.test/x", small.stream), 6);
	assert.equal(new TextDecoder().decode(body), "ababab");
});

test("a declared length over the cap is refused before reading", async () => {
	const { stream, stats } = streamOf(new Uint8Array(16), 1);
	const request = { headers: new Headers({ "content-length": "999999" }), body: stream };
	await assert.rejects(readRawBody(request, 1024), RequestBodyTooLargeError);
	assert.equal(stats.pulled, 0);
});

test("JSON bodies share the cap", async () => {
	const { stream } = streamOf(new TextEncoder().encode('{"a":"'));
	await assert.rejects(readJsonBody(post("https://kite.test/x", stream), 4096), RequestBodyTooLargeError);
	assert.deepEqual(await readJsonBody(post("https://kite.test/x", '{"a":1}'), 4096), { a: 1 });
	assert.deepEqual(await readJsonBody(post("https://kite.test/x", ""), 4096), {});
});

test("the relay route refuses an unsigned request without reading its body", async () => {
	globalThis.__kiteNodeEnv = { KITE_RUNTIME: "node", INBOUND_WEBHOOK_SECRET: "relay-secret" };
	const { stream, stats } = streamOf(new Uint8Array(64 * 1024));
	const response = await relayPost(
		post("https://kite.test/api/inbound", stream, { "x-kite-from": "a@b.test", "x-kite-to": "c@d.test" }),
	);
	assert.equal(response.status, 401);
	assert.equal(stats.pulled, 0);
});

test("the relay route stops reading a signed body past the receiving limit", async () => {
	globalThis.__kiteNodeEnv = { KITE_RUNTIME: "node", INBOUND_WEBHOOK_SECRET: "relay-secret" };
	const { stream, stats } = streamOf(new Uint8Array(1024 * 1024));
	const response = await relayPost(
		post("https://kite.test/api/inbound", stream, {
			"x-mailflare-from": "a@b.test",
			"x-mailflare-to": "c@d.test",
			"x-mailflare-signature": "v1=00",
		}),
	);
	assert.equal(response.status, 413);
	assert.equal(stats.pulled <= 27, true, `pulled ${stats.pulled} MiB`);
	assert.equal(stats.cancelled, true);
});

async function databaseEnv(t, settings) {
	const db = new SqliteDatabase(":memory:");
	t.after(() => db.db.close());
	await applyMigrations(db, join(root, "drizzle/migrations"));
	db.db.prepare("INSERT OR IGNORE INTO app_settings (id, updated_at) VALUES ('default', 1)").run();
	for (const [column, value] of Object.entries(settings)) {
		db.db.prepare(`UPDATE app_settings SET ${column} = ? WHERE id = 'default'`).run(value);
	}
	const env = { KITE_RUNTIME: "node", DB: db, BUCKET: { get: async () => null } };
	globalThis.__kiteNodeEnv = env;
	return env;
}

test("the Resend event route caps the body before checking the signature", async (t) => {
	await databaseEnv(t, { resend_webhook_secret: `whsec_${Buffer.from("test").toString("base64")}` });
	const { stream, stats } = streamOf(new Uint8Array(64 * 1024));
	const response = await resendPost(post("https://kite.test/api/inbound/resend", stream));
	assert.equal(response.status, 413);
	assert.equal(stats.pulled <= 5, true, `pulled ${stats.pulled} chunks`);
	assert.equal(stats.cancelled, true);

	const small = await resendPost(post("https://kite.test/api/inbound/resend", "{}"));
	assert.equal(small.status, 401, "a small unsigned event still fails the signature check");
});

test("the SES route caps the notification body", async (t) => {
	const state = { token: "sns-token", topicArn: "arn:aws:sns:eu-west-1:1:kite", bucket: "b", region: "eu-west-1" };
	await databaseEnv(t, { ses_receiving: JSON.stringify(state) });
	const { stream, stats } = streamOf(new Uint8Array(64 * 1024));
	const response = await sesPost(post("https://kite.test/api/inbound/ses?token=sns-token", stream));
	assert.equal(response.status, 413);
	assert.equal(stats.pulled <= 9, true, `pulled ${stats.pulled} chunks`);

	const forbidden = await sesPost(
		post("https://kite.test/api/inbound/ses?token=wrong", streamOf(new Uint8Array(8)).stream),
	);
	assert.equal(forbidden.status, 403);
});
