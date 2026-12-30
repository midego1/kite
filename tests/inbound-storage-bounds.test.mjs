import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

// Inbound storage bounds (Mailflare #217, #219, #224): stored fields, offloaded HTML, raw objects nothing references
// and the edge's no-route answer, against the self-hosted database and file bucket.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = makeBundleDirectory("kite-inbound-storage-");
after(() => rmSync(outDir, { recursive: true, force: true }));

/** Automatic reading is not under test here; the real scheduler would pull in the whole agent. */
const stubAgentSchedule = {
	name: "stub-agent-schedule",
	setup(build) {
		build.onResolve({ filter: /^@\/lib\/agent\/auto-read\/schedule$/ }, (args) => ({
			path: args.path,
			namespace: "stub",
		}));
		build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
			contents: "export async function scheduleAgentWork() {}",
			loader: "js",
		}));
	},
};

await build({
	entryPoints: {
		inbound: join(root, "src/lib/email/inbound.ts"),
		incoming: join(root, "src/lib/email/incoming.ts"),
		intake: join(root, "src/lib/email/intake.ts"),
		providerIntake: join(root, "src/lib/email/provider-intake.ts"),
		providerIntakeUtils: join(root, "src/lib/email/provider-intake-utils.ts"),
		contacts: join(root, "src/lib/contacts/service.ts"),
		limits: join(root, "src/lib/email/inbound-limits.ts"),
		headers: join(root, "src/lib/email/provider-headers-utils.ts"),
		sweeper: join(root, "src/lib/email/raw-sweeper.ts"),
		sweeperUtils: join(root, "src/lib/email/raw-sweeper-utils.ts"),
		runtime: join(root, "server/runtime/sqlite-database.ts"),
		migrate: join(root, "server/runtime/migrate.ts"),
		bucket: join(root, "server/runtime/file-bucket.ts"),
		queue: join(root, "server/runtime/queue.ts"),
		deliver: join(root, "src/lib/email/inbound-deliver.ts"),
		reply: join(root, "src/lib/agent/reply.ts"),
		s3: join(root, "src/lib/storage/s3-utils.ts"),
		smtp: join(root, "server/runtime/smtp.ts"),
	},
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	splitting: true,
	sourcemap: "inline",
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "silent",
	packages: "external",
	tsconfig: join(root, "tsconfig.json"),
	plugins: [stubAgentSchedule],
	alias: {
		"cloudflare:workers": join(root, "server/runtime/cloudflare-workers.ts"),
		"next/headers": "next/headers.js",
		"next/server": "next/server.js",
	},
});
const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
const { processInboundMessage } = await load("inbound");
const { resolveIncomingMail, NO_ROUTE } = await load("incoming");
const { intakeIncomingMail } = await load("intake");
const { intakeProviderMail } = await load("providerIntake");
const { providerRawKey, resendDelivery, resendRecipients } = await load("providerIntakeUtils");
const { upsertContactFromAddress } = await load("contacts");
const limits = await load("limits");
const { readProviderHeaderMap } = await load("headers");
const { sweepOrphanedRawMail } = await load("sweeper");
const sweeperUtils = await load("sweeperUtils");
const { SqliteDatabase } = await load("runtime");
const { applyMigrations } = await load("migrate");
const { FileBucket } = await load("bucket");
const { ensureQueueTable } = await load("queue");
const { deliverInboundMessage } = await load("deliver");
const { getReplyRecipients } = await load("reply");
const { parseListObjects } = await load("s3");
const { startSmtpListener } = await load("smtp");

// The Worker entrypoint itself, for its email handler; the app's request handler is not part of it.
const workerDir = makeBundleDirectory("kite-inbound-storage-worker-");
after(() => rmSync(workerDir, { recursive: true, force: true }));
await build({
	entryPoints: { worker: join(root, "worker.ts") },
	outdir: workerDir,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "silent",
	packages: "external",
	tsconfig: join(root, "tsconfig.json"),
	plugins: [
		{
			name: "stub-worker-runtime",
			setup(builder) {
				builder.onResolve({ filter: /^vinext\/server\/fetch-handler$|^cloudflare:workers$/ }, ({ path }) => ({
					path,
					namespace: "stub",
				}));
				builder.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({
					contents:
						path === "cloudflare:workers"
							? "export const env = undefined; export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }"
							: "export default { fetch() { throw new Error('not in an email run'); } };",
					loader: "js",
				}));
			},
		},
	],
});
const { default: worker } = await import(pathToFileURL(join(workerDir, "worker.mjs")).href);

const realFetch = globalThis.fetch;
after(() => {
	globalThis.fetch = realFetch;
});
// A new contact is looked up on Gravatar; nothing leaves the test.
globalThis.fetch = async () => new Response("", { status: 404 });
// Delivery logs what it drops; keep the test output readable.
for (const level of ["info", "warn", "error"]) console[level] = () => {};

const encoder = new TextEncoder();
const DAY = 24 * 60 * 60 * 1000;

async function setup(t) {
	const database = new SqliteDatabase(":memory:");
	const directory = mkdtempSync(join(tmpdir(), "kite-inbound-storage-bucket-"));
	t.after(() => {
		database.db.close();
		rmSync(directory, { recursive: true, force: true });
	});
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, created_at) VALUES ('owner', 'owner@example.com', 'hash', 'Owner', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('domain-1', 'owner', 'example.com', 'zone-1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mailbox-a', 'owner', 'domain-1', 'a', 1);
		INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, action, reject_reason, priority, created_at)
			VALUES ('rule-1', 'owner', 'domain-1', 'domain', 'blocked@example.com', 'recipient', 'exact', 'reject', 'Go away', 10, 1);
	`);
	const bucket = new FileBucket(directory);
	const env = { DB: database, BUCKET: bucket };
	globalThis.__kiteNodeEnv = env;
	t.after(() => delete globalThis.__kiteNodeEnv);
	const put = async (key, text) => {
		await bucket.put(key, encoder.encode(text));
		return key;
	};
	const exists = async (key) => (await bucket.head(key)) !== null;
	const row = (sql, ...params) => database.db.prepare(sql).get(...params);
	return { database, env, bucket, put, exists, row };
}

const message = (headers, body = "Hello there") =>
	`From: Sender <sender@partner.test>\r\nTo: a@example.com\r\nSubject: Hi\r\n${headers}\r\n${body}\r\n`;

const empty = {
	subject: null,
	text: null,
	html: null,
	messageId: null,
	fromAddr: null,
	toAddr: null,
	ccAddr: null,
	bccAddr: null,
	replyTo: null,
	inReplyTo: null,
	references: [],
	date: null,
	attachments: [],
};

test("stored fields are cut without leaving half a character", () => {
	const subject = `${"a".repeat(997)}😀`;
	assert.equal(subject.length, 999);
	const capped = limits.capChars(subject, 998);
	assert.equal(capped.length, 997);
	assert.doesNotMatch(capped, /[\ud800-\udbff]$/);
	assert.equal(limits.capChars("short", 998), "short");
	assert.equal(limits.capChars(null, 5), null);
	// Three bytes a character, and a cut that would land inside one.
	const text = limits.boundParsedEmail({ ...empty, text: `a${"日".repeat(200_000)}` }).text;
	const bytes = encoder.encode(text);
	assert.ok(bytes.byteLength <= 450_000 && bytes.byteLength > 449_990);
	assert.doesNotMatch(new TextDecoder().decode(bytes), /\uFFFD/);
	assert.equal(limits.boundParsedEmail({ ...empty, text: "abc" }).text, "abc");
});

test("boundParsedEmail keeps oversized fields insertable", () => {
	const fields = {
		subject: "s".repeat(5000),
		text: "t".repeat(2_000_000),
		html: "h".repeat(3_000_000),
		messageId: `<${"m".repeat(5000)}@x>`,
		fromAddr: `${"f".repeat(1200)}@example.com`,
		toAddr: Array.from({ length: 500 }, (_, index) => `person${index}@example.com`).join(", "),
		ccAddr: "x".repeat(9000),
		bccAddr: null,
		replyTo: null,
		inReplyTo: `<${"r".repeat(600)}@x>`,
		references: ["<ok@x>", `<${"r".repeat(600)}@x>`, ...Array.from({ length: 30 }, (_, index) => `<r${index}@x>`)],
		date: null,
		attachments: [],
	};
	const parsed = limits.boundParsedEmail(fields);
	assert.equal(parsed.subject.length, 998);
	assert.ok(encoder.encode(parsed.text).byteLength <= 450_000);
	assert.ok(encoder.encode(parsed.html).byteLength <= 900_000);
	assert.equal(parsed.messageId, null);
	assert.equal(parsed.inReplyTo, null);
	assert.equal(parsed.fromAddr, null, "an over-long From falls back to the envelope sender");
	assert.ok(parsed.toAddr.length <= 8000);
	assert.match(parsed.toAddr, /@example\.com$/, "the list ends on a whole address");
	assert.equal(parsed.ccAddr, null, "a list with no whole address in the limit is dropped");
	assert.equal(parsed.references.length, 20);
	assert.equal(parsed.references.at(-1), "<r29@x>", "the newest references are kept");
	assert.equal(limits.boundParsedEmail(fields, { offloadHtml: true }).html.length, 3_000_000);
});

test("a delivered message with huge fields is stored, its HTML offloaded to the Mail store", async (t) => {
	const { env, put, exists, row } = await setup(t);
	const html = `<html><body>${"<p>Lots of words here.</p>".repeat(60_000)}</body></html>`;
	const raw = [
		"From: " + `${"f".repeat(400)}@partner.test`,
		"To: a@example.com",
		`Subject: ${"s".repeat(3000)}`,
		`Message-ID: <${"m".repeat(5000)}@partner.test>`,
		'Content-Type: multipart/alternative; boundary="b"',
		"",
		"--b",
		"Content-Type: text/plain",
		"",
		"t".repeat(78).concat("\r\n").repeat(30_000),
		"--b",
		"Content-Type: text/html",
		"",
		html,
		"--b--",
		"",
	].join("\r\n");
	const rawR2Key = await put(`inbound/${Date.now()}-big.eml`, raw);
	await processInboundMessage(env, { from: "bounce@partner.test", to: "a@example.com", rawR2Key });
	const stored = row(
		"SELECT id, subject, provider_message_id, length(text_body) AS text, html_body, html_body_key FROM messages WHERE raw_r2_key = ?",
		rawR2Key,
	);
	assert.ok(stored, "the message was stored");
	assert.equal(stored.subject.length, 998);
	assert.equal(stored.provider_message_id, null);
	assert.ok(stored.text <= 450_000);
	assert.equal(stored.html_body, null);
	assert.equal(stored.html_body_key, `bodies/${stored.id}.html`);
	assert.ok(await exists(stored.html_body_key), "the HTML body is in the Mail store");
	assert.ok(await exists(rawR2Key), "the raw message is kept");
	assert.ok(row("SELECT 1 FROM contacts WHERE user_id = 'owner'"), "the sender became a contact");
});

test("a message that cannot be parsed is dropped once, without a retry", async (t) => {
	const { env, put, exists, row } = await setup(t);
	const rawR2Key = await put(`inbound/${Date.now()}-bomb.eml`, message("", "a\r\n".repeat(200_000)));
	await processInboundMessage(env, { from: "x@partner.test", to: "a@example.com", rawR2Key });
	assert.equal(await exists(rawR2Key), false);
	assert.equal(row("SELECT count(*) AS count FROM messages").count, 0);
});

test("raw objects are deleted on the paths that store nothing, and kept when a message names them", async (t) => {
	const { env, database, put, exists } = await setup(t);
	const cases = [
		["nobody@example.com", "no route"],
		["blocked@example.com", "reject rule"],
		["a@unknown.test", "unknown domain"],
	];
	for (const [to, reason] of cases) {
		const rawR2Key = await put(`inbound/${Date.now()}-${reason.replaceAll(" ", "-")}.eml`, message(""));
		await processInboundMessage(env, { from: "x@partner.test", to, rawR2Key });
		assert.equal(await exists(rawR2Key), false, reason);
	}
	// An earlier delivery stored this one before its mailbox was disabled: the message keeps its raw object.
	const shared = await put(`inbound/${Date.now()}-shared.eml`, message(""));
	database.db
		.prepare(
			"INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, raw_r2_key, created_at) VALUES ('m1', 'owner', 'mailbox-a', 'inbound', 'x@partner.test', 'a@example.com', 'received', ?, 1)",
		)
		.run(shared);
	database.db.exec("UPDATE mailboxes SET disabled = 1");
	await processInboundMessage(env, { from: "x@partner.test", to: "a@example.com", rawR2Key: shared });
	assert.equal(await exists(shared), true);
});

test("a failed routing lookup keeps the raw object for the retry", async (t) => {
	const { env, put, exists } = await setup(t);
	const rawR2Key = await put(`inbound/${Date.now()}-retry.eml`, message(""));
	const broken = {
		...env,
		DB: { prepare: () => ({ bind: () => broken.DB.prepare(), all: fail, raw: fail, run: fail, first: fail }) },
	};
	async function fail() {
		throw new Error("D1 is down");
	}
	await assert.rejects(() => processInboundMessage(broken, { from: "x@partner.test", to: "a@example.com", rawR2Key }));
	assert.equal(await exists(rawR2Key), true);
	assert.equal(
		await resolveIncomingMail(broken, "x@partner.test", "a@example.com"),
		null,
		"a failed lookup is not a miss",
	);
});

test("intake refuses an address nothing routes and stores nothing, but stores real mail", async (t) => {
	const { env, bucket } = await setup(t);
	const sent = [];
	env.INBOUND_QUEUE = { send: async (body) => sent.push(body) };
	assert.equal(await resolveIncomingMail(env, "x@partner.test", "nobody@example.com"), NO_ROUTE);
	const rejected = [];
	const input = { from: "x@partner.test", raw: encoder.encode(message("")).buffer, headers: {} };
	const miss = await intakeIncomingMail(
		env,
		{ ...input, to: "nobody@example.com" },
		{ reject: (reason) => rejected.push(reason) },
	);
	assert.deepEqual(miss, { action: "reject", reason: "No such recipient here" });
	assert.deepEqual(rejected, ["No such recipient here"]);
	assert.equal((await bucket.list({ prefix: "inbound/" })).objects.length, 0);
	assert.equal(sent.length, 0);
	const hit = await intakeIncomingMail(env, { ...input, to: "a@example.com" }, {});
	assert.equal(hit.action, "store");
	assert.equal(sent.length, 1);
});

test("two first messages from one sender at once both get the contact", async (t) => {
	const { env, row } = await setup(t);
	const input = { userId: "owner", address: "New Sender <new@partner.test>", source: "inbound" };
	const [first, second] = await Promise.all([
		upsertContactFromAddress(env, input),
		upsertContactFromAddress(env, input),
	]);
	assert.equal(first.email, "new@partner.test");
	assert.equal(second.id, first.id);
	assert.equal(row("SELECT count(*) AS count FROM contacts").count, 1);
});

test("the provider header map is bounded and carries no verification claims", () => {
	const raw = encoder.encode(
		[
			"Authentication-Results: mx.example; dmarc=pass",
			"ARC-Authentication-Results: i=1; mx.example; dmarc=pass",
			"Received: from somewhere",
			"Received-SPF: pass",
			"Return-Path: <x@partner.test>",
			"X-SES-Spam-Verdict: PASS",
			"Auto-Submitted: auto-replied",
			"Precedence: bulk",
			"List-Id: <list.partner.test>",
			`X-Long: ${"v".repeat(5000)}`,
			"Precedence: second",
			...Array.from({ length: 300 }, (_, index) => `X-Pad-${index}: ${index}`),
			"",
			"body",
		].join("\r\n"),
	).buffer;
	const map = readProviderHeaderMap(raw);
	for (const name of [
		"authentication-results",
		"arc-authentication-results",
		"received",
		"received-spf",
		"return-path",
		"x-ses-spam-verdict",
	])
		assert.equal(map[name], undefined, name);
	assert.equal(map["auto-submitted"], "auto-replied");
	assert.equal(map.precedence, "bulk", "the first value wins");
	assert.equal(map["list-id"], "<list.partner.test>");
	assert.equal(map["x-long"].length, 2000);
	assert.equal(Object.keys(map).length, 200);
});

test("dueRawObjects stops at the first object that is not a week old", () => {
	const now = new Date(30 * DAY);
	const object = (key, age) => ({ key, uploaded: new Date(now.getTime() - age) });
	assert.deepEqual(
		sweeperUtils.dueRawObjects(
			[object("inbound/1-a.eml", 8 * DAY), object("inbound/2-b.eml", 7 * DAY - 1), object("inbound/3-c.eml", 8 * DAY)],
			now,
		),
		{ due: ["inbound/1-a.eml"], reachedYoung: true },
	);
	assert.deepEqual(sweeperUtils.dueRawObjects([object("inbound/1-a.eml", 7 * DAY)], now), {
		due: ["inbound/1-a.eml"],
		reachedYoung: false,
	});
	assert.equal(sweeperUtils.parseRawSweepState('{"version":1,"after":"inbound/1-a.eml"}').after, "inbound/1-a.eml");
	for (const text of [null, "nope", '{"version":2,"after":"inbound/x"}', '{"version":1,"after":"drafts/x"}'])
		assert.equal(sweeperUtils.parseRawSweepState(text), null);
	assert.deepEqual(sweeperUtils.queuedRawKeys('{"from":"a","rawR2Key":"inbound/1-a.eml","to":"b"}'), [
		"inbound/1-a.eml",
	]);
	assert.deepEqual(sweeperUtils.queuedRawKeys('{"rawR2Key":"external/x/1/2.eml"}'), []);
});

test("the sweeper deletes only week-old inbound objects nothing references, and resumes where it stopped", async (t) => {
	const { env, database, put, exists } = await setup(t);
	const keys = [];
	for (let index = 0; index < 7; index++)
		keys.push(await put(`inbound/${1_000_000 + index}-k${index}.eml`, message("")));
	const other = await put("drafts/d1.eml", "draft");
	database.db
		.prepare(
			"INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, raw_r2_key, created_at) VALUES ('m1', 'owner', 'mailbox-a', 'inbound', 'x@partner.test', 'a@example.com', 'received', ?, 1)",
		)
		.run(keys[1]);
	ensureQueueTable(database.db);
	database.db
		.prepare(
			"INSERT INTO node_queue_messages (queue, body, attempts, available_at, created_at) VALUES ('inbound', ?, 0, 0, 0)",
		)
		.run(JSON.stringify({ from: "x", to: "y", rawR2Key: keys[2] }));
	const later = new Date(Date.now() + 8 * DAY);

	const first = await sweepOrphanedRawMail(env, later, { pageSize: 2, maxPages: 2 });
	assert.deepEqual(first, { skipped: null, scanned: 4, removed: 2, after: keys[3] });
	assert.deepEqual(
		await Promise.all(keys.map(exists)),
		[false, true, true, false, true, true, true],
		"a referenced object and one a pending queue message names are kept",
	);
	const second = await sweepOrphanedRawMail(env, later, { pageSize: 2, maxPages: 5 });
	assert.deepEqual(second, { skipped: null, scanned: 3, removed: 3, after: keys[6] });
	assert.equal(await exists(other), true, "only inbound/ is swept");
	const young = await put(`inbound/${Date.now() + 1}-young.eml`, message(""));
	assert.deepEqual(await sweepOrphanedRawMail(env, new Date()), {
		skipped: null,
		scanned: 0,
		removed: 0,
		after: keys[6],
	});
	assert.equal(await exists(young), true, "an object less than a day old is kept");
});

test("the sweeper waits while a Mail storage migration or a restore runs", async (t) => {
	const { env, database, bucket, put, exists } = await setup(t);
	const key = await put("inbound/1-orphan.eml", message(""));
	const later = new Date(Date.now() + 8 * DAY);
	database.db.exec(`
		INSERT INTO storage_migrations (id, object_class, from_store_id, to_store_id, status, created_at)
			VALUES ('job-1', 'mail', 'default', 'store-1', 'copying', 1);
	`);
	assert.deepEqual(await sweepOrphanedRawMail(env, later), { skipped: "storage_migration" });
	database.db.exec("UPDATE storage_migrations SET status = 'completed'");
	await bucket.put("system/backup-restore.json", JSON.stringify({ status: "restoring" }));
	assert.deepEqual(await sweepOrphanedRawMail(env, later), { skipped: "restore" });
	await bucket.put("system/backup-restore.json", JSON.stringify({ status: "failed", needsRecovery: true }));
	assert.deepEqual(await sweepOrphanedRawMail(env, later), { skipped: "restore" });
	assert.equal(await exists(key), true);
	await bucket.put("system/backup-restore.json", JSON.stringify({ status: "completed" }));
	assert.equal((await sweepOrphanedRawMail(env, later)).removed, 1);
	assert.equal(await exists(key), false);
});

/** `database` with every query that reads `domains` failing, as when D1 is unavailable for the routing lookup. */
function failingDomainLookups(database) {
	const broken = {
		bind: () => broken,
		all: refuse,
		raw: refuse,
		run: refuse,
		first: refuse,
	};
	async function refuse() {
		throw new Error("D1_ERROR: the database is unavailable");
	}
	return new Proxy(database, {
		get(target, property) {
			if (property === "prepare") return (sql) => (/"domains"/.test(sql) ? broken : target.prepare(sql));
			const value = target[property];
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** A live message for the Worker's `email` handler, recording what the handler did with it. */
function liveMessage(to, text = message("")) {
	const outcome = { rejected: null, forwarded: [] };
	return {
		outcome,
		message: {
			from: "x@partner.test",
			to,
			rawSize: text.length,
			raw: new Response(text).body,
			headers: new Headers({ subject: "Hi" }),
			setReject: (reason) => {
				outcome.rejected = reason;
			},
			forward: async (destination) => {
				outcome.forwarded.push(destination);
				throw new Error("destination address is not verified");
			},
		},
	};
}

test("the Worker refuses a definite no-route, and stores the message when the lookup fails", async (t) => {
	const { env, database, bucket } = await setup(t);
	const sent = [];
	const queue = { send: async (body) => sent.push(body) };
	const miss = liveMessage("nobody@example.com");
	await worker.email(miss.message, { ...env, INBOUND_QUEUE: queue }, {});
	assert.equal(miss.outcome.rejected, "No such recipient here");
	assert.equal(sent.length, 0);
	assert.equal((await bucket.list({ prefix: "inbound/" })).objects.length, 0, "nothing was stored");

	const outage = liveMessage("a@example.com");
	await worker.email(outage.message, { DB: failingDomainLookups(database), BUCKET: bucket, INBOUND_QUEUE: queue }, {});
	assert.equal(outage.outcome.rejected, null, "a failed lookup is not a refusal");
	assert.equal(sent.length, 1);
	assert.ok(await bucket.head(sent[0].rawR2Key), "the message waits in storage for the queue");
});

test("the Worker defers mail it cannot store or enqueue instead of bouncing it", async (t) => {
	const { env, bucket } = await setup(t);
	t.mock.method(console, "error", () => {});
	// Throwing makes Email Routing answer with a temporary SMTP failure, so the sender retries; setReject would bounce.
	const unqueued = liveMessage("a@example.com");
	const queueDown = {
		send: async () => {
			throw new Error("Queue send failed");
		},
	};
	await assert.rejects(worker.email(unqueued.message, { ...env, INBOUND_QUEUE: queueDown }, {}), /Queue send failed/);
	assert.equal(unqueued.outcome.rejected, null);
	// Each retry stores a new raw object, so the failed attempt's is deleted at once.
	assert.equal((await bucket.list({ prefix: "inbound/" })).objects.length, 0, "the raw object is not left behind");

	const unstored = liveMessage("a@example.com");
	const bucketDown = new Proxy(bucket, {
		get(target, property) {
			if (property === "put")
				return async () => {
					throw new Error("R2 put failed");
				};
			const value = target[property];
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const sent = [];
	await assert.rejects(
		worker.email(
			unstored.message,
			{ ...env, BUCKET: bucketDown, INBOUND_QUEUE: { send: async (body) => sent.push(body) } },
			{},
		),
		/R2 put failed/,
	);
	assert.equal(unstored.outcome.rejected, null);
	assert.equal(sent.length, 0);
});

test("the Worker forwards a kept copy only once the message is queued, so a retry never forwards it twice", async (t) => {
	const { env, database } = await setup(t);
	t.mock.method(console, "error", () => {});
	database.db.exec(`
		INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, action, forward_to, mailbox_id, keep_copy, priority, created_at)
			VALUES ('fwd-copy', 'owner', 'domain-1', 'domain', 'copy@example.com', 'recipient', 'exact', 'forward', 'copy@partner.test', 'mailbox-a', 1, 5, 1);
	`);
	const failing = liveMessage("copy@example.com");
	const queueDown = {
		send: async () => {
			throw new Error("Queue send failed");
		},
	};
	await assert.rejects(worker.email(failing.message, { ...env, INBOUND_QUEUE: queueDown }, {}), /Queue send failed/);
	assert.deepEqual(failing.outcome.forwarded, [], "nothing is forwarded before the message is queued");

	const sent = [];
	const delivered = liveMessage("copy@example.com");
	// The forward fails (liveMessage's destination is not verified): the message is queued, so it is not retried.
	await worker.email(delivered.message, { ...env, INBOUND_QUEUE: { send: async (body) => sent.push(body) } }, {});
	assert.deepEqual(delivered.outcome.forwarded, ["copy@partner.test"]);
	assert.equal(delivered.outcome.rejected, null);
	assert.equal(sent.length, 1);
});

test("mail that would fail the same way on every retry is refused at once", async (t) => {
	const { env, bucket } = await setup(t);
	const sent = [];
	const queue = { send: async (body) => sent.push(body) };
	// The header map travels in the queue message, which Cloudflare Queues cap at 128 KB.
	const huge = liveMessage("a@example.com");
	huge.message.headers = new Headers({ subject: "Hi", "x-padding": "x".repeat(130 * 1024) });
	await worker.email(huge.message, { ...env, INBOUND_QUEUE: queue }, {});
	assert.match(huge.outcome.rejected, /^Message rejected: the message headers are too large/);
	assert.equal(sent.length, 0);
	assert.equal((await bucket.list({ prefix: "inbound/" })).objects.length, 0, "nothing was stored");
});

/** Delivers raw text to mailbox-a through the queue, as intake stored it, and counts the mailbox's rows. */
async function redeliveries(t) {
	const context = await setup(t);
	const { env, row } = context;
	const count = () => row("SELECT count(*) AS count FROM messages WHERE mailbox_id = 'mailbox-a'").count;
	let next = 0;
	const deliver = async (text, from = "x@partner.test") => {
		next += 1;
		const rawR2Key = `inbound/${Date.now()}-${next}.eml`;
		// Without a fingerprint in the metadata, as raw objects stored before fingerprints were kept.
		await env.BUCKET.put(rawR2Key, encoder.encode(text), { customMetadata: { from, to: "a@example.com" } });
		await processInboundMessage(env, { from, to: "a@example.com", rawR2Key });
		return rawR2Key;
	};
	return { ...context, count, deliver };
}

const dated = (id, date, body = "The quarterly report") =>
	message(`Message-ID: <${id}@partner.test>\r\nDate: ${date}\r\n`, body);
const DATE = "Mon, 2 Nov 2026 10:00:00 +0000";

test("a sender's retry of a message already stored is not stored twice", async (t) => {
	const { count, deliver, exists } = await redeliveries(t);
	const original = dated("retry-1", DATE);
	await deliver(original);
	assert.equal(count(), 1);
	// The retry passed the edge again, which added its own header fields at the top: the same message all the same.
	const retried = await deliver(`Received: from mx.partner.test by mx.example.com\r\n${original}`);
	assert.equal(count(), 1, "the retry is recognised");
	assert.equal(await exists(retried), false, "and its raw object deleted");
	// The same Message-ID with another body, or from another envelope sender, is a message of its own.
	await deliver(dated("retry-1", DATE, "Something else"));
	assert.equal(count(), 2);
	await deliver(original, "y@elsewhere.test");
	assert.equal(count(), 3);
	// A sender that reuses a fixed Message-ID and body (a NAS alert, a cron job) sends each with a new Date.
	await deliver(dated("retry-1", "Mon, 2 Nov 2026 11:00:00 +0000"));
	assert.equal(count(), 4);
});

test("only an earlier copy received through intake in the last six days, and not suspect, hides a retry", async (t) => {
	const { database, count, deliver } = await redeliveries(t);
	const update = (sql, id) =>
		database.db.prepare(`UPDATE messages SET ${sql} WHERE provider_message_id = ?`).run(`<${id}@partner.test>`);
	const sixDays = 6 * 24 * 60 * 60;
	const now = Math.floor(Date.now() / 1000);
	const cases = [
		// A self-send: the Sent row carries the same Message-ID and must never hide the copy that comes back in.
		["sent", "direction = 'outbound', status = 'sent'", 2],
		["old", `created_at = ${now - sixDays - 60}`, 2],
		["recent", `created_at = ${now - sixDays + 60}`, 1],
		["imported", "raw_r2_key = 'imports/1-x.eml'", 2],
		// A forged copy sent ahead of the real message is filed as spam or fails DMARC; the real one still arrives.
		["spam", "status = 'spam'", 2],
		["suspicious", "spam_verdict = 'suspicious'", 2],
		["dmarc", `spam_signals = '[{"id":"dmarc_failed","score":3}]'`, 2],
		// A domain without DMARC still fails SPF or DKIM, and the phishing pattern is suspect whatever the score.
		["spf", `spam_signals = '[{"id":"spf_failed","score":2}]'`, 2],
		["dkim", `spam_signals = '[{"id":"dkim_failed","score":2}]'`, 2],
		["phishing", `spam_signals = '[{"id":"credential_phishing_pattern","score":2}]'`, 2],
		// Signals are matched by id: passed checks, and text that only mentions phishing, leave the copy trusted.
		["trusted", `spam_signals = '[{"id":"dmarc_passed","score":-2,"reason":"not phishing, spf_failed earlier"}]'`, 1],
	];
	let expected = 0;
	for (const [id, change, rows] of cases) {
		await deliver(dated(id, DATE));
		update(change, id);
		await deliver(dated(id, DATE));
		expected += rows;
		assert.equal(count(), expected, id);
	}
});

test("a message without a Date is never taken for a retry", async (t) => {
	const { count, deliver } = await redeliveries(t);
	const undated = message("Message-ID: <undated@partner.test>\r\n", "Backup completed");
	await deliver(undated);
	await deliver(undated);
	assert.equal(count(), 2);
});

test("the newest copies are compared first, past the five-candidate cap", async (t) => {
	const { database, count, deliver } = await redeliveries(t);
	const now = Math.floor(Date.now() / 1000);
	// A sender reusing one Message-ID sent seven messages over the last hour; the newest one is then retried.
	for (let index = 0; index < 7; index += 1) {
		await deliver(dated("fixed", `Mon, 2 Nov 2026 1${index}:00:00 +0000`));
		database.db
			.prepare("UPDATE messages SET created_at = ? WHERE id = (SELECT id FROM messages ORDER BY rowid DESC LIMIT 1)")
			.run(now - 3600 + index * 60);
	}
	assert.equal(count(), 7);
	await deliver(dated("fixed", "Mon, 2 Nov 2026 16:00:00 +0000"));
	assert.equal(count(), 7, "the retry of the newest is recognised");
});

test("intakeIncomingMail stores the fingerprint for the relay, SMTP and provider paths", async (t) => {
	const { env, bucket, count } = await redeliveries(t);
	const sent = [];
	const options = [];
	const queued = {
		...env,
		INBOUND_QUEUE: {
			send: async (body, sendOptions) => {
				sent.push(body);
				options.push(sendOptions);
			},
		},
	};
	const intake = (text) =>
		intakeIncomingMail(
			queued,
			{ from: "x@partner.test", to: "a@example.com", raw: encoder.encode(text).buffer, headers: {} },
			{},
		);
	const text = dated("relay-1", DATE);
	await intake(text);
	await intake(`Received: from smtp.partner.test\r\n${text}`);
	await intake(message("Message-ID: <undated-2@partner.test>\r\n"));
	const fingerprints = await Promise.all(
		sent.map(async (payload) => (await bucket.head(payload.rawR2Key)).customMetadata.fingerprint),
	);
	assert.match(fingerprints[0], /^[0-9a-f]{64}$/);
	assert.equal(fingerprints[1], fingerprints[0]);
	assert.equal(fingerprints[2], "none", "a message without a Date is marked as never compared");
	// JSON, so the queue stores exactly the bytes the size check measured.
	assert.deepEqual(options, [{ contentType: "json" }, { contentType: "json" }, { contentType: "json" }]);
	for (const payload of sent) await processInboundMessage(env, payload);
	assert.equal(count(), 2);
});

test("intake stores the fingerprint, so a retry is recognised without reading the earlier message", async (t) => {
	const { env, bucket, count } = await redeliveries(t);
	const sent = [];
	const queue = { send: async (body) => sent.push(body) };
	const text = dated("live-1", DATE);
	await worker.email(liveMessage("a@example.com", text).message, { ...env, INBOUND_QUEUE: queue }, {});
	await worker.email(
		liveMessage("a@example.com", `Received: from relay.partner.test\r\n${text}`).message,
		{ ...env, INBOUND_QUEUE: queue },
		{},
	);
	assert.equal(sent.length, 2);
	const heads = await Promise.all(sent.map((payload) => bucket.head(payload.rawR2Key)));
	assert.match(heads[0].customMetadata.fingerprint, /^[0-9a-f]{64}$/);
	assert.equal(heads[0].customMetadata.fingerprint, heads[1].customMetadata.fingerprint);
	for (const payload of sent) await processInboundMessage(env, payload);
	assert.equal(count(), 1);
});

test("a forward without a copy that failed is kept: in the rule's mailbox, or as its raw object", async (t) => {
	const { env, database, bucket, put, exists, row } = await setup(t);
	database.db.exec(`
		INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, action, forward_to, mailbox_id, keep_copy, priority, created_at)
			VALUES ('fwd-box', 'owner', 'domain-1', 'domain', 'boxed@example.com', 'recipient', 'exact', 'forward', 'elsewhere@partner.test', 'mailbox-a', 0, 5, 1),
			       ('fwd-none', 'owner', 'domain-1', 'domain', 'bare@example.com', 'recipient', 'exact', 'forward', 'elsewhere@partner.test', NULL, 0, 5, 1);
	`);
	// The Worker tried to forward, failed, and stored it for the queue.
	const sent = [];
	const live = liveMessage("boxed@example.com");
	await worker.email(live.message, { ...env, INBOUND_QUEUE: { send: async (body) => sent.push(body) } }, {});
	assert.deepEqual(live.outcome.forwarded, ["elsewhere@partner.test"]);
	assert.equal(live.outcome.rejected, null);
	assert.equal(sent.length, 1);
	await processInboundMessage(env, sent[0]);
	assert.equal(row("SELECT mailbox_id FROM messages WHERE raw_r2_key = ?", sent[0].rawR2Key)?.mailbox_id, "mailbox-a");

	const bare = await put(`inbound/${Date.now()}-bare.eml`, message(""));
	await processInboundMessage(env, { from: "x@partner.test", to: "bare@example.com", rawR2Key: bare });
	assert.equal(await exists(bare), true, "the only copy of the message is kept");
	assert.equal(row("SELECT count(*) AS count FROM messages WHERE raw_r2_key = ?", bare).count, 0);

	// Resend and SES cannot forward: such a message is not stored at all.
	const queued = [];
	const providerEnv = { ...env, INBOUND_QUEUE: { send: async (body) => queued.push(body) } };
	const input = { from: "x@partner.test", raw: encoder.encode(message("")).buffer, headers: {} };
	assert.deepEqual(await intakeIncomingMail(providerEnv, { ...input, to: "bare@example.com" }, {}), {
		action: "forward",
		forwardedTo: null,
	});
	assert.equal(queued.length, 0);
	// A runtime that can forward and failed stores it.
	const failed = await intakeIncomingMail(
		providerEnv,
		{ ...input, to: "bare@example.com" },
		{ forward: async () => false },
	);
	assert.equal(failed.action, "store");
	assert.equal(queued.length, 1);
	await bucket.delete(failed.rawR2Key);
});

test("a 25-post digest is delivered with every post as an attached message", async (t) => {
	const { env, put, row } = await setup(t);
	const posts = Array.from(
		{ length: 25 },
		(_, n) => `--d\r\n\r\nFrom: p${n}@list.test\r\nSubject: Post ${n}\r\n\r\nBody ${n}\r\n`,
	).join("");
	const raw = message(
		'Content-Type: multipart/mixed; boundary="m"\r\n',
		`--m\r\nContent-Type: text/plain\r\n\r\nToday's topics\r\n--m\r\nContent-Type: multipart/digest; boundary="d"\r\n\r\n${posts}--d--\r\n--m--`,
	);
	const rawR2Key = await put(`inbound/${Date.now()}-digest.eml`, raw);
	await processInboundMessage(env, { from: "list-bounces@list.test", to: "a@example.com", rawR2Key });
	const stored = row("SELECT id FROM messages WHERE raw_r2_key = ?", rawR2Key);
	assert.ok(stored, "the digest was stored");
	assert.equal(
		row(
			"SELECT count(*) AS count FROM message_attachments WHERE message_id = ? AND content_type = 'message/rfc822'",
			stored.id,
		).count,
		25,
	);
});

test("only a MIME limit drops the raw object; any other parse error is retried with it", async (t) => {
	const { env, put, exists } = await setup(t);
	const rawR2Key = await put(`inbound/${Date.now()}-retry.eml`, message(""));
	const input = {
		target: { mailboxId: "mailbox-a", userId: "owner" },
		from: "x@partner.test",
		to: "a@example.com",
		rawR2Key,
		deliveredAddress: "a@example.com",
		headers: undefined,
		authenticationResults: null,
	};
	const broken = {
		getReader() {
			throw new Error("the stream broke");
		},
	};
	await assert.rejects(() => deliverInboundMessage(env, { ...input, raw: broken }), /the stream broke/);
	assert.equal(await exists(rawR2Key), true);
	const outcome = await deliverInboundMessage(env, {
		...input,
		raw: encoder.encode(message("", "a\r\n".repeat(200_000))).buffer,
	});
	assert.equal(outcome.reason, "unparseable");
	assert.match(outcome.detail, /^Message rejected:/);
	assert.equal(await exists(rawR2Key), false);
});

test("the sweeper looks keys up in chunks and keeps a week, and an unreadable upload time counts as new", async (t) => {
	const { env, database, put, exists } = await setup(t);
	const keys = [];
	for (let index = 0; index < 600; index++)
		keys.push(await put(`inbound/${1_000_000 + index}-k${String(index).padStart(3, "0")}.eml`, "x"));
	database.db
		.prepare(
			"INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, raw_r2_key, created_at) VALUES ('m1', 'owner', 'mailbox-a', 'inbound', 'x@partner.test', 'a@example.com', 'received', ?, 1)",
		)
		.run(keys[550]);
	const sixDays = new Date(Date.now() + 6 * DAY);
	assert.deepEqual(await sweepOrphanedRawMail(env, sixDays), { skipped: null, scanned: 0, removed: 0, after: null });
	assert.equal(await exists(keys[0]), true, "six days is not old enough");
	const result = await sweepOrphanedRawMail(env, new Date(Date.now() + 8 * DAY));
	assert.deepEqual(result, { skipped: null, scanned: 600, removed: 599, after: keys[599] });
	assert.equal(await exists(keys[550]), true, "a key referenced in the second lookup chunk is kept");

	const now = new Date(100 * DAY);
	assert.deepEqual(sweeperUtils.dueRawObjects([{ key: "inbound/1-a.eml", uploaded: new Date(Number.NaN) }], now), {
		due: [],
		reachedYoung: true,
	});
	const listing = parseListObjects(
		"<ListBucketResult><Contents><Key>inbound/1-a.eml</Key><Size>1</Size></Contents><Contents><Key>inbound/2-b.eml</Key><LastModified>not a date</LastModified></Contents><Contents><Key>inbound/3-c.eml</Key><LastModified>2020-01-01T00:00:00.000Z</LastModified></Contents></ListBucketResult>",
	);
	const ages = listing.objects.map((object) => Date.now() - object.uploaded.getTime());
	assert.ok(ages[0] < DAY && ages[1] < DAY, "a missing or unreadable LastModified reads as now, not 1970");
	assert.equal(listing.objects[2].uploaded.toISOString(), "2020-01-01T00:00:00.000Z");
});

test("a reply to stored mail over the MIME limits goes to the row's From", async (t) => {
	const { env, put } = await setup(t);
	const user = { id: "owner", role: "user", isPrimaryAdmin: false, email: "owner@example.com" };
	const rawR2Key = await put("inbound/1-old.eml", message("Reply-To: desk@partner.test\r\n", "a\r\n".repeat(200_000)));
	const context = { env, user, mailboxId: "mailbox-a" };
	const source = { fromAddr: "Sender <sender@partner.test>", toAddr: "a@example.com", ccAddr: null, rawR2Key };
	assert.deepEqual(await getReplyRecipients(context, source, false), { to: "sender@partner.test", cc: "" });
	const fine = await put("inbound/2-ok.eml", message("Reply-To: desk@partner.test\r\n"));
	assert.equal((await getReplyRecipients(context, { ...source, rawR2Key: fine }, false)).to, "desk@partner.test");
});

/** One SMTP session over a raw socket: each command's reply code. */
async function smtpSession(port, commands) {
	const { connect } = await import("node:net");
	const socket = connect(port, "127.0.0.1");
	socket.setEncoding("utf8");
	let buffer = "";
	const replies = [];
	const waiting = [];
	socket.on("data", (chunk) => {
		buffer += chunk;
		for (let end = buffer.search(/\r\n/); end !== -1; end = buffer.search(/\r\n/)) {
			const line = buffer.slice(0, end);
			buffer = buffer.slice(end + 2);
			if (/^\d{3} /.test(line)) waiting.shift()?.(line);
		}
	});
	const reply = () => new Promise((resolve) => waiting.push(resolve));
	await reply();
	for (const command of commands) {
		const answer = reply();
		socket.write(command);
		replies.push((await answer).slice(0, 3));
	}
	socket.end();
	return replies;
}

test("the SMTP listener answers a MIME limit with 552 and still takes good mail", async (t) => {
	const { env } = await setup(t);
	const queued = [];
	env.INBOUND_QUEUE = { send: async (body) => queued.push(body) };
	const server = startSmtpListener(
		env,
		{ sendRaw: async () => false },
		{ port: 0, host: "127.0.0.1", maxSize: 36 * 1024 * 1024, tls: null },
	);
	t.after(() => new Promise((resolve) => server.close(resolve)));
	await new Promise((resolve) => (server.server.listening ? resolve() : server.server.once("listening", resolve)));
	const { port } = server.server.address();
	const send = (body) =>
		smtpSession(port, [
			"EHLO partner.test\r\n",
			"MAIL FROM:<x@partner.test>\r\n",
			"RCPT TO:<a@example.com>\r\n",
			"DATA\r\n",
			`${body}\r\n.\r\n`,
			"QUIT\r\n",
		]);
	assert.deepEqual(await send(message("", "a\r\n".repeat(200_000))), ["250", "250", "250", "354", "552", "221"]);
	assert.equal(queued.length, 0);
	assert.deepEqual(await send(message("")), ["250", "250", "250", "354", "250", "221"]);
	assert.equal(queued.length, 1);
	assert.deepEqual(
		await smtpSession(port, [
			"EHLO partner.test\r\n",
			"MAIL FROM:<x@partner.test>\r\n",
			"RCPT TO:<nobody@example.com>\r\n",
			"QUIT\r\n",
		]),
		["250", "250", "550", "221"],
	);
});

test("Resend recipients: the header lists plus received_for, whichever of them names the mailbox", () => {
	assert.deepEqual(
		resendRecipients({
			to: ["Team <list@lists.test>"],
			cc: ["A@Example.com"],
			bcc: null,
			received_for: ["b@example.com", "a@example.com"],
		}),
		["b@example.com", "a@example.com", "list@lists.test", "a@example.com"],
	);
	assert.deepEqual(resendRecipients({}), []);
});

test("a Resend delivery needs a time the key can start with", () => {
	assert.deepEqual(resendDelivery({ id: "e1", created_at: "2026-04-03T22:13:42.674Z" }), {
		id: "e1",
		receivedAt: Date.UTC(2026, 3, 3, 22, 13, 42, 674),
	});
	assert.equal(resendDelivery({ id: "e1" }), null);
	assert.equal(resendDelivery({ id: "e1", created_at: "not a time" }), null);
});

test("a provider key is stable per message and recipient, sorts by time and holds no address", async () => {
	const delivery = { id: "e1", receivedAt: 1_800_000_000_000 };
	const key = await providerRawKey(delivery, "a@example.com");
	assert.match(key, /^inbound\/1800000000000-[0-9a-f]{32}\.eml$/);
	assert.equal(await providerRawKey(delivery, "a@example.com"), key);
	assert.notEqual(await providerRawKey(delivery, "b@example.com"), key);
	assert.notEqual(await providerRawKey({ ...delivery, id: "e2" }, "a@example.com"), key);
});

test("a repeated provider delivery reaches each mailbox once, and a forward that names the mailbox only in received_for arrives", async (t) => {
	const { env, database, row } = await setup(t);
	database.db.exec(`
		UPDATE domains SET receiving_provider = 'resend';
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mailbox-b', 'owner', 'domain-1', 'b', 1);
	`);
	const sent = [];
	const queued = { ...env, INBOUND_QUEUE: { send: async (body) => sent.push(body) } };
	const raw = encoder.encode(dated("one", DATE, "Hello there")).buffer;
	const email = {
		id: "e1",
		from: "sender@partner.test",
		to: ["list@lists.test"],
		cc: ["a@example.com"],
		received_for: ["b@example.com"],
		created_at: "2026-04-03T22:13:42.674Z",
	};
	const deliver = () =>
		intakeProviderMail(queued, {
			provider: "resend",
			from: email.from,
			recipients: resendRecipients(email),
			raw,
			delivery: resendDelivery(email),
		});

	// A webhook per recipient, or Svix retrying one that failed halfway, calls again with the same message.
	assert.deepEqual(await deliver(), { delivered: 2, dropped: null });
	assert.deepEqual(await deliver(), { delivered: 2, dropped: null });
	assert.deepEqual(sent.map(({ to }) => to).sort(), [
		"a@example.com",
		"a@example.com",
		"b@example.com",
		"b@example.com",
	]);
	for (const payload of sent) await processInboundMessage(env, payload);
	assert.equal(row("SELECT count(*) AS count FROM messages").count, 2);
	assert.equal(row("SELECT count(*) AS count FROM messages WHERE mailbox_id = 'mailbox-a'").count, 1);
	assert.equal(row("SELECT count(*) AS count FROM messages WHERE mailbox_id = 'mailbox-b'").count, 1);

	// Without a usable time every call gets a raw object of its own, and the Message-ID, envelope and body still
	// recognise the repeat.
	sent.length = 0;
	await intakeProviderMail(queued, {
		provider: "resend",
		from: email.from,
		recipients: ["a@example.com"],
		raw,
		delivery: null,
	});
	for (const payload of sent) await processInboundMessage(env, payload);
	assert.equal(sent.length, 1);
	assert.equal(row("SELECT count(*) AS count FROM messages WHERE mailbox_id = 'mailbox-a'").count, 1);
});

test("two queue messages for one provider delivery at the same moment store one row", async (t) => {
	const { env, database, row } = await setup(t);
	database.db.exec("UPDATE domains SET receiving_provider = 'resend'");
	const sent = [];
	const queued = { ...env, INBOUND_QUEUE: { send: async (body) => sent.push(body) } };
	const raw = encoder.encode(message("Message-ID: <two@partner.test>\r\n")).buffer;
	const input = {
		provider: "resend",
		from: "sender@partner.test",
		recipients: ["a@example.com"],
		raw,
		delivery: { id: "e2", receivedAt: Date.now() },
	};
	await intakeProviderMail(queued, input);
	await intakeProviderMail(queued, input);
	await Promise.all(sent.map((payload) => processInboundMessage(env, payload)));
	assert.equal(row("SELECT count(*) AS count FROM messages").count, 1);
});

test("Resend's addresses count only on domains that receive through Resend; SES's envelope is taken as it is", async (t) => {
	const { env, database } = await setup(t);
	database.db.exec(`
		UPDATE domains SET receiving_provider = 'resend';
		INSERT INTO domains (id, user_id, hostname, zone_id, status, receiving_provider, created_at)
			VALUES ('domain-2', 'owner', 'cloudflare.test', 'zone-2', 'active', 'cloudflare', 1),
			       ('domain-3', 'owner', 'none.test', 'zone-3', 'active', 'none', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at)
			VALUES ('mailbox-c', 'owner', 'domain-2', 'c', 1), ('mailbox-n', 'owner', 'domain-3', 'n', 1);
	`);
	const sent = [];
	const queued = { ...env, INBOUND_QUEUE: { send: async (body) => sent.push(body) } };
	const raw = encoder.encode(message("")).buffer;
	const warnings = [];
	t.mock.method(console, "warn", (line) => {
		if (String(line).includes("email.provider_recipient_dropped")) warnings.push(JSON.parse(line));
	});
	const recipients = ["c@cloudflare.test", "n@none.test", "a@example.com", "stranger@elsewhere.test"];

	assert.deepEqual(await intakeProviderMail(queued, { provider: "resend", from: "x@partner.test", recipients, raw }), {
		delivered: 1,
		dropped: null,
	});
	assert.deepEqual(
		sent.map(({ to }) => to),
		["a@example.com"],
	);
	assert.deepEqual(warnings.map(({ fields }) => fields.domain).sort(), ["cloudflare.test", "none.test"]);
	assert.ok(!JSON.stringify(warnings).includes("c@cloudflare.test"), "a domain, never an address");

	// SES names the envelope, so its recipients are taken whatever the domain's setting says, as before.
	sent.length = 0;
	await intakeProviderMail(queued, { provider: "ses", from: "x@partner.test", recipients, raw });
	assert.deepEqual(sent.map(({ to }) => to).sort(), ["a@example.com", "c@cloudflare.test", "n@none.test"]);
});

test("a Resend message reaches at most 50 addresses, and addresses elsewhere do not use them up", async (t) => {
	const { env, database } = await setup(t);
	const local = Array.from({ length: 60 }, (_, index) => `person${index}`);
	database.db.exec("UPDATE domains SET receiving_provider = 'resend'");
	const insert = database.db.prepare(
		"INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES (?, 'owner', 'domain-1', ?, 1)",
	);
	for (const part of [...local, "first"]) insert.run(`mailbox-${part}`, part);
	const sent = [];
	const queued = { ...env, INBOUND_QUEUE: { send: async (body) => sent.push(body) } };
	const logged = [];
	t.mock.method(console, "warn", (line) => {
		if (String(line).includes("email.provider_recipients_capped")) logged.push(JSON.parse(line).fields);
	});
	const named = local.map((part) => `${part}@example.com`);
	const foreign = Array.from({ length: 60 }, (_, index) => `person${index}@elsewhere.test`);
	await intakeProviderMail(queued, {
		provider: "resend",
		from: "x@partner.test",
		recipients: resendRecipients({ received_for: ["first@example.com"], to: foreign, cc: named }),
		raw: encoder.encode(message("")).buffer,
	});
	assert.equal(sent.length, 50);
	assert.equal(sent[0].to, "first@example.com");
	assert.deepEqual(logged, [{ provider: "resend", count: 61 }]);
});
