import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./bundle-directory.mjs";
import { root } from "./modules-bundle.mjs";

/**
 * A server whose mail and backups are in two S3 stores that can go out of reach, for backups run through the real
 * runner, queue consumer and cron code. Only the network, the clock and the migration status are stand-ins: the
 * storage config really finds the stores' names with `RESOLVE_HOST`, and `queue` hands messages over when they are due.
 */
const directory = makeBundleDirectory("kite-backup-outage-");
const scratch = mkdtempSync(join(tmpdir(), "kite-backup-outage-"));
const cleanUp = () => {
	for (const path of [directory, scratch]) rmSync(path, { recursive: true, force: true });
};
after(cleanUp);
// A run that fails before its tests or is stopped gets no `after`.
process.once("exit", cleanUp);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => process.exit(1));

await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { FileBucket } from "./server/runtime/file-bucket.ts";
			export { InProcessQueue } from "./server/runtime/queue.ts";
			export { startScheduler } from "./server/runtime/scheduler.ts";
			export { clearHalfWrittenFiles, findHalfWrittenFiles } from "./server/runtime/half-written-files.ts";
			export { clearUnfinishedUploads, UnfinishedUploads } from "./server/runtime/unfinished-uploads.ts";
			export { whenAlone } from "./server/runtime/data-lock.ts";
			export { resumeInterruptedBackups } from "./server/runtime/interrupted-backups.ts";
			export { withStorage } from "./src/lib/storage/router.ts";
			export { withProgress } from "./src/lib/storage/progress.ts";
			export { copyObject } from "./src/lib/storage/migration.ts";
			export { S3Bucket } from "./src/lib/storage/s3-bucket.ts";
			export { clearStorageConfigCache } from "./src/lib/storage/config.ts";
			export { sealSetting } from "./src/lib/security/secret-box.ts";
			export { startSafetyRecovery, startStoredRestore, startUploadedRestore } from "./src/lib/backups/restore.ts";
			export { createSafetyBackup } from "./src/lib/backups/safety.ts";
			export { readRestoreJob } from "./src/lib/backups/restore-job-store.ts";
			export { processRestoreMessage, runRestoreMaintenance } from "./src/lib/backups/restore-job.ts";
			export { processBackupObjectsMessage, retryBackupObjectsCopy, startBackupObjectsRestore } from "./src/lib/backups/objects.ts";
			import { processBackupRunMessage } from "./src/lib/backups/runner.ts";
			export const runDatabaseBackup = (env, backupId, waits) =>
				processBackupRunMessage(env, { kind: "backup.run", backupId, waits });
			export { deleteExpiredBackups, processBackupRunMessage, runScheduledDatabaseBackup } from "./src/lib/backups/runner.ts";
			export { BackupBusyError, createBackupRecord, deleteBackup, failStaleBackups, getBackupHealth, listBackups } from "./src/lib/backups/service.ts";
			export { collectAlertSnapshot } from "./src/lib/alerts/snapshot.ts";
			export { ALERT_POLICY, evaluateAlertRules, renderAlertEmail } from "./src/lib/alerts/rules-utils.ts";
			export { refuseCopy } from "./src/lib/backups/objects-utils.ts";
			export { objectClassOf } from "./src/lib/storage/object-classes-utils.ts";
			export { newInboundRawKey } from "./src/lib/email/inbound.ts";
			export { rawDraftKey } from "./src/lib/jmap/blobs.ts";
			export { sentRawKey } from "./src/lib/external-accounts/submit-utils.ts";
			export { externalRawKey } from "./src/lib/external-accounts/sync-utils.ts";
			export { attachmentObjectKey } from "./src/lib/email/attachment-name-utils.ts";
			export { htmlBodyObjectKey } from "./src/lib/email/bodies-utils.ts";
			export { sweepOrphanedRawMail } from "./src/lib/email/raw-sweeper.ts";
			export { runTrashRetention } from "./src/lib/email/trash-retention.ts";
			export { runDeleteObjectsMessage } from "./src/lib/email/object-deletes.ts";
			export { permanentlyDeleteMessages } from "./src/lib/email/permanent-delete.ts";
			export { getDb } from "./src/db/index.ts";
			export { bulkItems, deleteItemForever } from "./src/lib/drive/items.ts";
			export { processMailboxPurge } from "./src/lib/mailboxes/delete.ts";
			export { purgeDrive } from "./src/lib/drive/retention.ts";
			export { removeDomainForUser } from "./src/lib/domains/service.ts";
			export { leavePlace, sweepHeldPlaces, takePlace } from "./src/lib/email/held-notices.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export { runInboundQueueMessage } from "./src/lib/email/inbound-queue.ts";
			export { intakeIncomingMail } from "./src/lib/email/intake.ts";
			export { startSmtpListener } from "./server/runtime/smtp.ts";
			export * as resendRoute from "./src/app/api/inbound/resend/route.ts";
			export * as sesRoute from "./src/app/api/inbound/ses/route.ts";
			export * as objectsRoute from "./src/app/api/backups/[id]/objects/route.ts";
			export * as backupRoute from "./src/app/api/backups/[id]/route.ts";
			export * as backupsRoute from "./src/app/api/backups/route.ts";
		`,
		resolveDir: root,
		sourcefile: "backup-outage-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	sourcemap: "inline",
	absWorkingDir: root,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "next/server": "next/server.js", "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	plugins: [
		{
			name: "stand-ins",
			setup(builder) {
				const stub = (filter, contents) => {
					const path = String(filter);
					builder.onResolve({ filter }, () => ({ path, namespace: "stub" }));
					builder.onLoad({ filter: /.*/, namespace: "stub" }, (file) =>
						file.path === path ? { contents, loader: "js" } : undefined,
					);
				};
				stub(
					/^@\/lib\/migrations\/service$/,
					"export const getMigrationStatus = async () => ({ pending: [], unknown: [] });",
				);
				stub(
					/^next\/headers$/,
					`export const cookies = async () => ({ get: (name) => globalThis.__testCookies?.[name] });
					 export const headers = async () => new Headers();`,
				);
			},
		},
	],
	logLevel: "silent",
});
export const lib = await import(pathToFileURL(join(directory, "entry.mjs")).href);

const migrated = join(scratch, "migrated.db");
{
	const db = new lib.SqliteDatabase(migrated);
	await lib.applyMigrations(db, join(root, "drizzle/migrations"));
	db.db.pragma?.("wal_checkpoint(TRUNCATE)");
	db.db.close();
}

export const MINUTE = 60_000;
/** How often a queue delivers a message before it drops it (`max_retries` in wrangler.jsonc). */
export const DELIVERIES = 4;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
/** 02:00 UTC, when the schedule runs. */
export const START = Date.UTC(2026, 9, 1, 2);
const HOSTS = { "mail.files.example.net": "mail", "backups.files.example.net": "backups" };
/** A cold store's host, whose name never resolves. */
const NOWHERE = "cold.files.example.net";
/** A store may answer fewer keys than asked for. */
const LIST_PAGE = 20;
const NO_SUCH_KEY = "<Error><Code>NoSuchKey</Code><Message>No such key</Message></Error>";

/** The metadata an object was sent with, by its bytes, so a test can put an object in a store without any. */
const metadataOf = new WeakMap();

/** An S3 bucket as far as whole objects, ranges, looks, deletes and lists go. `headersOf` adds headers to an object. */
async function answer(objects, url, init, etagOf, headersOf) {
	const [, bucket, ...rest] = url.pathname.split("/");
	assert.ok(bucket);
	const key = rest.map(decodeURIComponent).join("/");
	const method = init?.method ?? "GET";
	if (!key) {
		const prefix = url.searchParams.get("prefix") ?? "";
		const after = url.searchParams.get("start-after") ?? "";
		const names = [...objects.keys()].filter((name) => name.startsWith(prefix) && name > after).sort();
		const page = names.slice(0, Math.min(Number(url.searchParams.get("max-keys") ?? 1000), LIST_PAGE));
		const entries = page.map(
			(name) =>
				`<Contents><Key>${name}</Key><Size>${objects.get(name).byteLength}</Size><LastModified>2026-10-01T00:00:00.000Z</LastModified><ETag>"1"</ETag></Contents>`,
		);
		return new Response(
			`<ListBucketResult><IsTruncated>${page.length < names.length}</IsTruncated><NextContinuationToken>next</NextContinuationToken>${entries.join("")}</ListBucketResult>`,
		);
	}
	if (method === "PUT") {
		const bytes = new Uint8Array(await new Response(init.body).arrayBuffer());
		objects.set(key, bytes);
		metadataOf.set(
			bytes,
			Object.fromEntries([...new Headers(init.headers)].filter(([name]) => name.startsWith("x-amz-meta-"))),
		);
	}
	if (method === "DELETE") return (objects.delete(key), new Response(null, { status: 204 }));
	const found = objects.get(key);
	if (!found) return new Response(method === "HEAD" ? null : NO_SUCH_KEY, { status: 404 });
	const range = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get("range") ?? "");
	const body = range ? found.slice(Number(range[1]), Number(range[2]) + 1) : found;
	const headers = {
		...headersOf(metadataOf.get(found) ?? {}),
		etag: `"${etagOf(found)}"`,
		"content-length": String(body.byteLength),
	};
	if (range) headers["content-range"] = `bytes ${range[1]}-${range[2]}/${found.byteLength}`;
	return new Response(method === "GET" ? body : null, { status: range ? 206 : 200, headers });
}

export const MAILS = 45;
/** The raw mail of 45 messages, one attachment and one large body: three batches and two more. */
export const FILES = MAILS + 2;

export async function outageFixture(t, { settings = "" } = {}) {
	t.mock.timers.enable({ apis: ["Date"], now: START });
	const home = mkdtempSync(join(scratch, "test-"));
	const path = join(home, "kite.db");
	cpSync(migrated, path);
	const db = new lib.SqliteDatabase(path);
	const stores = { mail: new Map(), backups: new Map() };
	/** `down[name](now)`: the store's name does not resolve; `failing[name](key, method)`: the store answers 500, or what it returns. */
	const down = { mail: () => false, backups: () => false };
	const failing = { mail: () => false, backups: () => false };
	/** `etags[name](bytes)`: what the store says of an object. */
	const etags = { mail: () => "1", backups: () => "1" };
	/** `altering[name](key)`: the store keeps other bytes of the same length than it was sent. */
	const altering = { mail: () => false, backups: () => false };
	/** `headers[name](metadata)`: what the store answers with an object besides its size and ETag. */
	const headers = { mail: (metadata) => metadata, backups: (metadata) => metadata };
	/** Every request, as `<store> <method> <key>`. */
	const requests = [];
	const writes = [];
	const queue = [];
	const files = new lib.FileBucket(join(home, "files"));
	const raw = {
		DB: db,
		BUCKET: files,
		KITE_RUNTIME: "node",
		APP_ENCRYPTION_KEY: "invented-key-for-backup-outage-tests",
		RESOLVE_HOST: async (host) => {
			if (host === NOWHERE || down[HOSTS[host]]?.(Date.now())) throw new Error("getaddrinfo EAI_AGAIN");
			return ["93.184.216.34"];
		},
		OUTBOUND_QUEUE: {
			send: async (body, options) =>
				void queue.push({ body: structuredClone(body), due: Date.now() + (options?.delaySeconds ?? 0) * 1000 }),
		},
	};
	t.mock.method(globalThis, "fetch", async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input);
		const name = HOSTS[url.host];
		assert.ok(name, `an unexpected request to ${url.host}`);
		const key = url.pathname.split("/").slice(2).join("/");
		const method = init?.method ?? "GET";
		requests.push(`${name} ${key ? method : "LIST"} ${key || url.searchParams.get("prefix")}`);
		const failure = await failing[name](key, method);
		if (failure === "network") throw new TypeError("fetch failed");
		if (failure) {
			const { status = 500, code = "InternalError" } = failure;
			return new Response(`<Error><Code>${code}</Code></Error>`, { status });
		}
		if (init?.method === "PUT") writes.push(`${name}/${key}`);
		if (init?.method !== "PUT" || !altering[name](key))
			return answer(stores[name], url, init, etags[name], headers[name]);
		const sent = new Uint8Array(await new Response(init.body).arrayBuffer());
		return answer(stores[name], url, { ...init, body: sent.fill(88) }, etags[name], headers[name]);
	});
	const credentials = await lib.sealSetting(raw, JSON.stringify({ accessKeyId: "id", secretAccessKey: "invented" }));
	for (const [host, name] of Object.entries(HOSTS)) {
		db.db
			.prepare(
				`INSERT INTO storage_stores (id, name, provider, endpoint, region, bucket, addressing, credentials, created_at, updated_at)
				 VALUES (?, ?, 'minio', ?, 'us-east-1', 'kite', 'path', ?, 1, 1)`,
			)
			.run(`sto_${name}`, name, host, credentials);
		db.db
			.prepare("INSERT INTO storage_routes (object_class, store_id, updated_at) VALUES (?, ?, 1)")
			.run(name, `sto_${name}`);
	}
	db.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('owner', 'owner@example.com', 'hash', 'Owner', 'admin', 1, 1), ('other', 'other@example.com', 'hash', 'Other', 'user', 0, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('domain-1', 'owner', 'example.com', 'zone-1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mailbox-a', 'owner', 'domain-1', 'alex', 'personal', 1), ('mailbox-b', 'other', 'domain-1', 'other', 'personal', 1);
		UPDATE backup_settings SET include_objects = 1, enabled = 1, schedule_type = 'daily', retention_enabled = 1, retention_days = 5;
		${settings}
	`);
	const encode = (text) => new TextEncoder().encode(text);
	const message = db.db.prepare(
		"INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, raw_r2_key, html_body_key, body_size, created_at) VALUES (?, ?, ?, 'inbound', 'a@outside.test', 'alex@example.com', ?, 'Hello', 'received', ?, ?, ?, 1)",
	);
	const originals = new Map();
	const keep = (key, text) => originals.set(key, encode(text)) && stores.mail.set(key, encode(text));
	for (let index = 0; index < MAILS; index++) {
		const id = `msg-${String(index).padStart(2, "0")}`;
		const others = index === 1;
		const body = index === 0 ? `bodies/${id}.html` : null;
		message.run(
			id,
			others ? "other" : "owner",
			others ? "mailbox-b" : "mailbox-a",
			`Subject ${index}`,
			rawKey(index),
			body,
			body ? 10 : null,
		);
		keep(rawKey(index), `raw mail ${index}`);
		if (body) keep(body, "<p>big</p>");
	}
	keep("attachments/msg-02/plan", "%PDF");
	db.db.exec(
		"INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, created_at) VALUES ('att-1', 'msg-02', 'plan.pdf', 'application/pdf', 4, 'attachments/msg-02/plan', 1)",
	);
	const env = lib.withStorage(raw);
	globalThis.__kiteNodeEnv = env;
	globalThis.__testCookies = { ep_session: { value: await lib.createSession(env, "owner") } };
	lib.clearStorageConfigCache();
	t.after(() => {
		delete globalThis.__kiteNodeEnv;
		delete globalThis.__testCookies;
		lib.clearStorageConfigCache();
		db.db.close();
		// At once: a file of tests would leave one database for each of them until it ends.
		rmSync(home, { recursive: true, force: true });
	});

	const setTime = (at) => t.mock.timers.setTime(Math.max(at, Date.now()));
	const deliver = async (body) => {
		if (body.kind === "backup.restore") await lib.processRestoreMessage(env, body);
		else await lib.processBackupObjectsMessage(env, body);
	};
	/** Hands over what is due until `end`, moving the clock from one message to the next; without it, until none is left. */
	const work = async (end = Infinity) => {
		for (let delivered = 0; ; delivered++) {
			assert.ok(delivered < 2000, "the queue never empties");
			queue.sort((a, b) => a.due - b.due);
			if (!queue.length || queue[0].due > end) break;
			const { body, due } = queue.shift();
			setTime(due);
			await deliver(body);
		}
		if (end !== Infinity) setTime(end);
	};
	const rows = () => db.db.prepare("SELECT * FROM backups ORDER BY created_at DESC, id").all();
	const row = (id) => db.db.prepare("SELECT * FROM backups WHERE id = ?").get(id);
	const listed = async (id) => (await lib.listBackups(env)).find((backup) => backup.id === id);
	/** A manual backup, and what the queue does with it. */
	const backUp = async (end) => {
		const id = await lib.createBackupRecord(env, "manual", "owner");
		await lib.runDatabaseBackup(env, id);
		await work(end);
		return id;
	};
	/** `days` nights of the 02:00 cron, each followed by the rest of its day. Answers the new backup of each night. */
	const nights = async (days) => {
		const made = [];
		for (let day = 0; day < days; day++) {
			const known = new Set(rows().map((backup) => backup.id));
			await lib.runScheduledDatabaseBackup(env, new Date());
			made.push(rows().find((backup) => !known.has(backup.id))?.id);
			await work(Date.now() + DAY);
		}
		return made;
	};
	const request = async (handler, method, id) => {
		const response = await handler(
			new Request(`https://kite.test/api/backups/${id}`, { method, headers: { Origin: "https://kite.test" } }),
			{ params: Promise.resolve({ id }) },
		);
		return { status: response.status, body: await response.json() };
	};
	const alerts = async () => {
		const snapshot = await lib.collectAlertSnapshot(env, new Date(), START - DAY, lib.ALERT_POLICY);
		return lib.evaluateAlertRules(snapshot, new Date());
	};
	const copied = (id) => [...stores.backups.keys()].filter((key) => key.includes(`-${id}/files/`));
	return {
		...{ env, raw, db, stores, files, down, failing, etags, altering, headers, requests, queue, writes, originals },
		...{ setTime, work, rows, row, listed, backUp, nights, request, alerts, copied },
	};
}

/** The ETag of a store that hashes what it holds. */
export const md5 = (bytes) => createHash("md5").update(bytes).digest("hex");
export const rawKey = (index) => `inbound/${String(index).padStart(2, "0")}.eml`;
