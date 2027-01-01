import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./bundle-directory.mjs";
import { root } from "./modules-bundle.mjs";

/**
 * A whole Kite Worker on a migrated database with a clock the test moves: the real `email`, `queue` and `scheduled`
 * handlers and the real routes, with mail in an S3 store that can go out of reach. Stand-ins are the queues (the
 * documented retries of Cloudflare Queues), the store's and the providers' HTTP, and the request's cookies.
 */
const directory = makeBundleDirectory("kite-storage-outage-");
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { default as worker } from "./worker.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { FileBucket } from "./server/runtime/file-bucket.ts";
			export { sendEmail } from "./src/lib/email/send.ts";
			export { loadSendStates } from "./src/lib/messages/send-state.ts";
			export { getDb } from "./src/db/index.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export { sealSetting } from "./src/lib/security/secret-box.ts";
			export { withStorage } from "./src/lib/storage/router.ts";
			export { clearStorageConfigCache } from "./src/lib/storage/config.ts";
			export { runDatabasePruning } from "./src/lib/maintenance/pruning.ts";
			export { POST as undoRoute } from "./src/app/api/send/undo/route.ts";
			export { POST as sendRoute } from "./src/app/api/send/route.ts";
			export { POST as draftCreateRoute } from "./src/app/api/drafts/route.ts";
			export { POST as sendNowRoute } from "./src/app/api/messages/[messageId]/send-now/route.ts";
			export { GET as originalRoute } from "./src/app/api/messages/[messageId]/original/route.ts";
			export { GET as attachmentRoute } from "./src/app/api/messages/[messageId]/attachments/[attachmentId]/route.ts";
			export { GET as zipRoute } from "./src/app/api/messages/[messageId]/attachments/zip/route.ts";
			export { POST as unsubscribeRoute } from "./src/app/api/messages/[messageId]/unsubscribe/route.ts";
			export { GET as messageRoute } from "./src/app/api/messages/[messageId]/route.ts";
			export { GET as threadRoute } from "./src/app/api/messages/[messageId]/thread/route.ts";
			export { GET as sharedFileRoute } from "./src/app/api/shared-files/[id]/route.ts";
			export { GET as exportRoute } from "./src/app/api/export/messages/route.ts";
			export { GET as driveFileRoute } from "./src/app/api/drive/files/[id]/content/route.ts";
			export { GET as driveAttachmentRoute } from "./src/app/api/drive/attachments/[id]/content/route.ts";
			export { POST as driveSaveRoute } from "./src/app/api/drive/attachments/[id]/save/route.ts";
			export { POST as driveBulkRoute } from "./src/app/api/drive/items/bulk/route.ts";
			export { GET as auditLogsRoute } from "./src/app/api/audit-logs/route.ts";
			export { GET as activityRoute } from "./src/app/api/activity/route.ts";
			export { GET as publicDriveRoute } from "./src/app/api/public/drive/[token]/content/route.ts";
			export { POST as bulkRoute } from "./src/app/api/messages/bulk/route.ts";
			export { POST as emptyRoute } from "./src/app/api/messages/empty/route.ts";
			export { importMessagesToMailbox } from "./src/lib/import/service.ts";
			export { DELETE as draftFileRoute } from "./src/app/api/drafts/[id]/attachments/[attachmentId]/route.ts";
			export { DELETE as draftRoute, GET as draftOpenRoute, PATCH as draftSaveRoute } from "./src/app/api/drafts/[id]/route.ts";
			export { POST as draftFilesRoute } from "./src/app/api/drafts/[id]/attachments/route.ts";
			export { draftVersion } from "./src/lib/email/draft-version.ts";
			export { GET as apiMessagesRoute } from "./src/app/api/v1/messages/route.ts";
			export { deleteMailboxWithContents } from "./src/lib/mailboxes/delete.ts";
			export { runTrashRetention } from "./src/lib/email/trash-retention.ts";
			export { deleteMessageWithObjects } from "./src/lib/email/message-cleanup.ts";
			export { deleteObjectsOrLater } from "./src/lib/email/object-deletes.ts";
			export { RESTORE_JOB_KEY } from "./src/lib/backups/restore-job-utils.ts";
			export { startScan } from "./src/lib/finance/payment-scan.ts";
			export { applySpamFeedbackWithReceipt } from "./src/lib/spam/feedback.ts";
			export { undoSpamReceipt } from "./src/lib/spam/report-receipts.ts";
			export { handleJmapRequest } from "./src/lib/jmap/handler.ts";
			export { generateLinkToken, hashLinkToken } from "./src/lib/drive/link-utils.ts";
			export { deleteStore } from "./src/lib/storage/stores.ts";
			export { purgeDrive } from "./src/lib/drive/retention.ts";
			export { sweepOrphanedRawMail } from "./src/lib/email/raw-sweeper.ts";
			export { startAttachmentJob, getAttachmentJobStatus } from "./src/lib/email/attachment-storage-jobs.ts";
			export { verifyAttachmentObjects } from "./src/lib/email/attachment-storage-report.ts";
		`,
		resolveDir: root,
		sourcefile: "storage-outage-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	absWorkingDir: root,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "next/server": "next/server.js", "next/navigation": "next/navigation.js" },
	plugins: [
		{
			name: "stub-worker-runtime",
			setup(builder) {
				const stubs = {
					"vinext/server/fetch-handler": "export default { fetch() { throw new Error('not in this test'); } };",
					"cloudflare:workers":
						"export const env = undefined; export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
					"next/headers":
						"export const cookies = async () => ({ get: (name) => globalThis.__testCookies?.[name] }); export const headers = async () => new Headers();",
				};
				builder.onResolve(
					{ filter: /^vinext\/server\/fetch-handler$|^cloudflare:workers$|^next\/headers$/ },
					(args) => ({
						path: args.path,
						namespace: "stub",
					}),
				);
				builder.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ contents: stubs[path], loader: "js" }));
			},
		},
	],
	logLevel: "silent",
});
export const app = await import(pathToFileURL(join(directory, "entry.mjs")).href);
/** The migrated database as bytes, so each test opens a copy instead of running every migration again. */
const migrated = await (async () => {
	const database = new app.SqliteDatabase(":memory:");
	await app.applyMigrations(database, join(root, "drizzle/migrations"));
	const bytes = database.db.serialize();
	database.db.close();
	return bytes;
})();
for (const level of ["info", "warn", "error", "log"]) console[level] = () => {};

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
const START = Date.parse("2026-03-02T09:00:00Z");
const ORIGIN = "https://kite.test";
const STORE_HOST = "files.example.net";
const NO_SUCH_KEY = "<Error><Code>NoSuchKey</Code><Message>No such key</Message></Error>";

/** ListObjectsV2 of the keys under a prefix, in one page. */
function listFromStore(objects, { pathname, searchParams }) {
	const base = `${pathname.replace(/\/$/, "")}/`;
	const after = searchParams.get("start-after") ?? "";
	const keys = [...objects.keys()].map((path) => path.slice(base.length)).sort();
	const contents = keys
		.filter((key) => key.startsWith(searchParams.get("prefix") ?? "") && key > after)
		.map((key) => {
			const { bytes, at } = objects.get(base + key);
			return `<Contents><Key>${key}</Key><Size>${bytes.byteLength}</Size><ETag>"1"</ETag><LastModified>${at}</LastModified></Contents>`;
		});
	return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${contents.join("")}</ListBucketResult>`);
}

/** The answer to a `bytes=a-b` read of an object. */
function rangeFromStore(bytes, range, headers) {
	const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(range);
	const part = bytes.slice(Number(from), to ? Number(to) + 1 : undefined);
	const contentRange = `bytes ${from}-${Number(from) + part.byteLength - 1}/${bytes.byteLength}`;
	const length = String(part.byteLength);
	return new Response(part, {
		status: 206,
		headers: { ...headers, "content-length": length, "content-range": contentRange },
	});
}

function answerFromStore(objects, url, { method = "GET", body, headers }) {
	const path = url.pathname;
	if (url.searchParams.has("list-type")) return listFromStore(objects, url);
	if (method === "PUT") {
		const sent = new Headers(headers);
		const metadata = [...sent].filter(([name]) => name.startsWith("x-amz-meta-"));
		objects.set(path, { bytes: new Uint8Array(body), metadata, at: new Date().toISOString() });
	}
	if (method === "DELETE") objects.delete(path);
	const found = objects.get(path);
	if (!found && method !== "DELETE") return new Response(method === "HEAD" ? null : NO_SUCH_KEY, { status: 404 });
	const answered = {
		etag: '"1"',
		"content-length": String(found?.bytes.byteLength ?? 0),
		...Object.fromEntries(found?.metadata ?? []),
	};
	const range = new Headers(headers).get("range");
	if (method === "GET" && range) return rangeFromStore(found.bytes, range, answered);
	return new Response(method === "GET" ? found.bytes : null, { headers: answered });
}

/** Two pauses of the event loop, so work running side by side takes turns at every request. */
const breathe = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

/**
 * `outage` is null, "blocked" (the store's name does not resolve, so the router leaves it out and answers null),
 * "network" (every request to it fails) or "config" (the saved stores cannot be read). `runtime` is "node" or
 * "cloudflare"; `state.receive(stream)` reads a file sent in pieces. Cloudflare resolves no names itself, so there a store is blocked by an address Kite refuses.
 *
 * `state.refused` names objects a healthy store refuses for good, by path (a function answers request by request); `state.outageFrom` the one whose request
 * starts an outage. `timers` are further clocks the test moves itself (`setTimeout`). `state.fault(method, path)` answers for any request with what it fails with, or null.
 */
export async function outageFixture(t, { runtime = "node", timers = [] } = {}) {
	t.mock.timers.enable({ apis: ["Date", ...timers], now: START });
	const database = new app.SqliteDatabase(migrated);
	const files = mkdtempSync(join(tmpdir(), "kite-storage-outage-"));
	t.after(() => {
		database.db.close();
		rmSync(files, { recursive: true, force: true });
	});
	database.db.exec(`
		INSERT OR IGNORE INTO app_settings (id, updated_at) VALUES ('default', 1);
		UPDATE app_settings SET agent_enabled = 1, agent_external_auto_read_allowed = 1;
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at)
			VALUES ('owner', 'owner@example.com', 'hash', 'Owner', 'admin', 1, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, sending_enabled, created_at)
			VALUES ('domain-1', 'owner', 'example.com', 'zone-1', 'active', 'resend', 1, 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at)
			VALUES ('mbx', 'owner', 'domain-1', 'owner', 'personal', 1);
		INSERT INTO assistant_addresses (id, domain_id, local_part, enabled, created_at)
			VALUES ('asa-1', 'domain-1', 'assistant', 1, 1);
		INSERT INTO user_ai_settings (user_id, assistant_email_enabled, assistant_email_daily_limit, updated_at)
			VALUES ('owner', 1, 20, 1);
	`);

	const state = { outage: null, refused: new Map(), objects: new Map(), sent: [], asked: 0, storeRequests: 0 };
	t.mock.method(globalThis, "fetch", async (input, init = {}) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		await breathe();
		if (url.host === STORE_HOST) {
			state.storeRequests += 1;
			// A store that takes the request and never answers it.
			if (state.outage === "hang") await new Promise(() => {});
			if (state.outageFrom === url.pathname) state.outage = "network";
			if (state.outage) throw new TypeError("fetch failed: secret detail");
			const refused = state.fault?.(init.method ?? "GET", url.pathname) ?? state.refused.get(url.pathname);
			const refusal = typeof refused === "function" ? refused() : refused;
			if (refusal === "network") throw new TypeError("fetch failed: secret detail");
			if (refusal && !(refusal.only && refusal.only !== (init.method ?? "GET")))
				return new Response(`<Error><Code>${refusal.code}</Code><Message>No</Message></Error>`, {
					status: refusal.status,
				});
			// A large file comes in pieces, as fast as the line of the test lets it.
			const receive = state.receive ?? ((body) => new Response(body).arrayBuffer());
			const body = init.body instanceof ReadableStream ? await receive(init.body) : init.body;
			return answerFromStore(state.objects, url, { ...init, body });
		}
		if (url.host === "api.resend.com") {
			const mail = JSON.parse(init.body);
			// The operational alerts of the cron are not what these tests count.
			if (!/operational alert/.test(mail.subject)) state.sent.push(mail);
			return Response.json({ id: `resend-${state.sent.length}` });
		}
		if (url.host === "ai.example.net") {
			state.asked += 1;
			const message = { role: "assistant", content: "Jan said 4000." };
			const usage = { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 };
			const choices = [{ index: 0, message, finish_reason: "stop" }];
			return Response.json({ id: "a", object: "chat.completion", created: 1, model: "test-model", choices, usage });
		}
		throw new Error(`Unexpected request to ${url.host}`);
	});

	// Cloudflare Queues as the consumers in wrangler.jsonc use them: one message at a time and three retries.
	const waiting = [];
	let nextId = 0;
	const queue = (name) => ({
		send: async (body, options = {}) => {
			if (state.queueDown?.(name, body)) throw new Error("Queue send failed");
			const at = Date.now() + (options.delaySeconds ?? 0) * SECOND;
			waiting.push({ id: `q${++nextId}`, name, body: structuredClone(body), attempts: 1, at });
		},
	});
	const resolveHost = async () => {
		if (state.outage === "blocked") throw new Error("getaddrinfo EAI_AGAIN");
		return ["93.184.216.34"];
	};
	const prepare = database.prepare.bind(database);
	t.mock.method(database, "prepare", (sql) => {
		if (state.outage === "config" && /from storage_stores/i.test(sql)) throw new Error("D1_ERROR: secret detail");
		return prepare(sql);
	});
	const raw = {
		DB: database,
		BUCKET: new app.FileBucket(files),
		INBOUND_QUEUE: queue("kite-inbound"),
		OUTBOUND_QUEUE: queue("kite-outbound"),
		AGENT_QUEUE: queue("kite-agent"),
		APP_URL: ORIGIN,
		APP_ENCRYPTION_KEY: "invented-key-for-storage-outage-tests",
		RESEND_API_KEY: "re_test_only",
		KITE_TELEMETRY: "0",
		AI_BASE_URL: "https://ai.example.net/v1",
		AI_API_KEY: "test-key",
		AI_MODEL: "test-model",
		...(runtime === "node" ? { KITE_RUNTIME: "node", RESOLVE_HOST: resolveHost } : {}),
	};
	const credentials = await app.sealSetting(raw, JSON.stringify({ accessKeyId: "id", secretAccessKey: "invented" }));
	database.db
		.prepare(
			`INSERT INTO storage_stores (id, name, provider, endpoint, region, bucket, addressing, credentials, created_at, updated_at)
			 VALUES ('sto_mail', 'Mail', 'minio', '${STORE_HOST}', 'us-east-1', 'mail', 'path', ?, 1, 1)`,
		)
		.run(credentials);
	database.db.exec(
		"INSERT INTO storage_routes (object_class, store_id, updated_at) VALUES ('mail', 'sto_mail', 1), ('drive', 'sto_mail', 1)",
	);
	app.clearStorageConfigCache();
	t.after(() => app.clearStorageConfigCache());
	const env = app.withStorage(raw);
	globalThis.__kiteNodeEnv = env;
	globalThis.__testCookies = { ep_session: { value: await app.createSession(env, "owner") } };
	t.after(() => {
		delete globalThis.__kiteNodeEnv;
		delete globalThis.__testCookies;
	});

	const setOutage = (outage) => {
		state.outage = outage;
		if (runtime === "cloudflare") {
			const endpoint = outage === "blocked" ? "localhost" : STORE_HOST;
			database.db.prepare("UPDATE storage_stores SET endpoint = ? WHERE id = 'sto_mail'").run(endpoint);
		}
		app.clearStorageConfigCache();
	};
	/** One delivery of a queue message to the Worker, with what Cloudflare does after `ack` or `retry`. */
	const consume = async (message) => {
		const { id, attempts, body, name } = message;
		let retry = null;
		const delivery = { id, attempts, body: structuredClone(body), ack() {}, retry: (options) => (retry = options) };
		await app.worker.queue({ queue: name, messages: [delivery] }, raw);
		if (retry && attempts <= 3)
			waiting.push({ ...message, attempts: attempts + 1, at: Date.now() + retry.delaySeconds * SECOND });
	};
	const cron = async () => {
		const work = [];
		const ctx = { waitUntil: (promise) => work.push(promise) };
		await app.worker.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now() }, raw, ctx);
		await Promise.all(work);
	};
	const take = (due) => waiting.splice(waiting.indexOf(due), 1)[0];
	/** Moves the clock: every queue message is delivered at its time, and the five-minute cron runs every `cronEvery`. */
	const advance = async (ms, { cronEvery = Math.max(5 * MINUTE, ms / 12) } = {}) => {
		const end = Date.now() + ms;
		let nextCron = Date.now() + cronEvery;
		for (;;) {
			const due = waiting.reduce((first, one) => (!first || one.at < first.at ? one : first), null);
			const at = Math.min(due?.at ?? Infinity, nextCron);
			if (at > end) break;
			if (at > Date.now()) t.mock.timers.setTime(at);
			if (due && due.at <= nextCron) await consume(take(due));
			else {
				nextCron += cronEvery;
				await cron();
			}
		}
		t.mock.timers.setTime(end);
	};

	const all = (sql, ...params) => database.db.prepare(sql).all(...params);
	const post = async (route, body, params) => {
		const request = new Request(`${ORIGIN}/api/test`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: ORIGIN },
			body: JSON.stringify(body ?? {}),
		});
		const response = await route(request, { params: Promise.resolve(params ?? {}) });
		return { status: response.status, body: await response.json() };
	};
	const get = (route, params = {}, search = "", headers = {}) =>
		route(new Request(`${ORIGIN}/api/test${search}`, { headers }), { params: Promise.resolve(params) });
	/** An object of the store, by its key. */
	const objects = {
		put: (key, text) =>
			state.objects.set(`/mail/${key}`, {
				bytes: new TextEncoder().encode(text),
				metadata: [],
				at: new Date().toISOString(),
			}),
		refuse: (key, refusal = { status: 403, code: "InvalidObjectState" }) => state.refused.set(`/mail/${key}`, refusal),
		has: (key) => state.objects.has(`/mail/${key}`),
		remove: (key) => assert.ok(state.objects.delete(`/mail/${key}`), `${key} was there`),
	};
	return { database, raw, env, state, waiting, setOutage, consume, take, cron, advance, all, post, get, objects };
}

/** A mail with one file that goes out in a minute. */
export async function waitingSend({ env, all }, overrides = {}) {
	const content = new TextEncoder().encode("the file").buffer;
	const { messageId } = await app.sendEmail(env, {
		userId: "owner",
		mailboxId: "mbx",
		from: "owner@example.com",
		to: "to@example.net",
		subject: "Later",
		text: "Hi",
		scheduledAt: new Date(Date.now() + MINUTE),
		attachments: [{ filename: "b.txt", type: "text/plain", content, disposition: "attachment" }],
		...overrides,
	});
	const message = () => all("SELECT status FROM messages WHERE id = ?", messageId)[0]?.status;
	const job = () => all("SELECT status, error FROM outbound_jobs WHERE message_id = ?", messageId)[0];
	return { messageId, message, job };
}

/** Hands a message to the Worker's `email` handler, as Cloudflare Email Routing does. */
export async function receive({ raw }, { to = "owner@example.com", id = "one", from = "jan@example.net" } = {}) {
	const boundary = "b1";
	const text = [
		`From: Jan <${from}>`,
		`To: ${to}`,
		"Subject: Roof quote",
		`Message-ID: <${id}@example.net>`,
		`Date: ${new Date().toUTCString()}`,
		"MIME-Version: 1.0",
		`Content-Type: multipart/mixed; boundary=${boundary}`,
	];
	const domain = from.split("@")[1];
	const headers = new Headers(text.slice(0, 5).map((line) => line.split(/: (.*)/s).slice(0, 2)));
	headers.set(
		"authentication-results",
		`mx.cloudflare.net; spf=pass smtp.mailfrom=${from}; dmarc=pass header.from=${domain}`,
	);
	const body = ["", `--${boundary}`, "Content-Type: text/plain", "", "What did Jan say?", `--${boundary}`];
	const file = [
		"Content-Type: text/plain",
		'Content-Disposition: attachment; filename="q.txt"',
		"",
		"4000",
		`--${boundary}--`,
		"",
	];
	const bytes = new TextEncoder().encode(
		[`Authentication-Results: ${headers.get("authentication-results")}`, ...text, ...body, ...file].join("\r\n"),
	);
	let rejected = null;
	await app.worker.email(
		{
			from,
			to,
			headers,
			raw: new Response(bytes).body,
			rawSize: bytes.length,
			setReject: (why) => (rejected = why),
			forward() {},
		},
		raw,
		{ waitUntil() {} },
	);
	assert.equal(rejected, null);
}

/**
 * Makes the database fail once, at its `nth` statement or batch from now: "before" it runs, or "after" it did (its
 * answer is lost). `reached()` says whether it came that far.
 */
export function failDatabaseOnce(t, database, nth, when) {
	let count = 0;
	const attempt = async (run) => {
		const failing = ++count === nth;
		if (failing && when === "before") throw new Error("D1_ERROR: secret detail");
		const result = await run();
		if (failing) throw new Error("D1_ERROR: secret detail");
		return result;
	};
	const prepare = database.prepare.bind(database);
	const batch = database.batch.bind(database);
	const wrap = (real) => ({
		real,
		bind: (...values) => wrap(real.bind(...values)),
		...Object.fromEntries(
			["run", "all", "raw", "first"].map((name) => [name, (...args) => attempt(() => real[name](...args))]),
		),
	});
	const mocks = [
		t.mock.method(database, "prepare", (sql) => wrap(prepare(sql))),
		t.mock.method(database, "batch", (statements) => attempt(() => batch(statements.map((one) => one.real ?? one)))),
	];
	return { reached: () => count >= nth, restore: () => mocks.forEach(({ mock }) => mock.restore()) };
}
