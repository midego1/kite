import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

/**
 * The per-user bounce and complaint list (migration 0116, ported from upstream Mailflare #376 and the DSN rule of
 * af62349): returned mail fills it, and every send checks it when accepted and again at delivery, against the
 * self-hosted database and file bucket.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundleDirectory = makeBundleDirectory("kite-suppression-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));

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
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { FileBucket } from "./server/runtime/file-bucket.ts";
			export { processOutboundQueue, sendEmail } from "./src/lib/email/send.ts";
			export { sendMailboxAutoReply } from "./src/lib/email/auto-reply.ts";
			export { listedModuleRecipients } from "./src/lib/email/module-send.ts";
			export * as composer from "./src/components/compose/suppressed-recipients-utils.ts";
			export { deliverInboundMessage } from "./src/lib/email/inbound-deliver.ts";
			export * from "./src/lib/email/suppression.ts";
			export * as utils from "./src/lib/email/suppression-utils.ts";
			export { confirmAgentSend, getAgentSendRequest, requestAgentSend } from "./src/lib/agent/approvals/utils.ts";
		`,
		resolveDir: root,
		sourcefile: "suppression-entry.ts",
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
	plugins: [stubAgentSchedule],
	alias: {
		"cloudflare:workers": "./server/runtime/cloudflare-workers.ts",
		"next/headers": "next/headers.js",
		"next/server": "next/server.js",
	},
	logLevel: "silent",
});
const m = await import(pathToFileURL(join(bundleDirectory, "entry.mjs")).href);
const { utils } = m;

const realFetch = globalThis.fetch;
after(() => {
	globalThis.fetch = realFetch;
});
// Nothing leaves the test (Gravatar lookups, webhooks).
globalThis.fetch = async () => new Response("", { status: 404 });
for (const level of ["info", "warn", "error"]) console[level] = () => {};

const encoder = new TextEncoder();
const DAY = 24 * 60 * 60 * 1000;

async function fixture(t) {
	const database = new m.SqliteDatabase(":memory:");
	const directory = mkdtempSync(join(tmpdir(), "kite-suppression-bucket-"));
	t.after(() => {
		database.db.close();
		rmSync(directory, { recursive: true, force: true });
	});
	await m.applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at)
			VALUES ('owner', 'owner@one.test', 'hash', 'Owner', 'admin', 1, 1), ('mate', 'mate@one.test', 'hash', 'Mate', 'user', 0, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, sending_enabled, created_at)
			VALUES ('one', 'owner', 'one.test', 'zone', 'active', 'cloudflare', 1, 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb', 'owner', 'one', 'owner', 'shared', 1);
		INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES ('acc', 'mb', 'mate', 'full_access', 1);
	`);
	const sent = [];
	const queued = [];
	let counter = 0;
	const env = {
		DB: database,
		BUCKET: new m.FileBucket(directory),
		EMAIL: {
			send: async (message) => {
				sent.push(message);
				return { messageId: `<sent-${(counter += 1)}@one.test>` };
			},
		},
		OUTBOUND_QUEUE: { send: async (body) => queued.push(body) },
		REALTIME: { getByName: () => ({ fetch: async () => new Response("ok") }) },
		KITE_RUNTIME: "node",
	};
	globalThis.__kiteNodeEnv = env;
	t.after(() => delete globalThis.__kiteNodeEnv);
	const rows = (sql, ...params) => database.db.prepare(sql).all(...params);
	const list = (userId = "owner") =>
		rows(
			"SELECT address, reason, detail, report_count FROM email_suppressions WHERE user_id = ? ORDER BY address",
			userId,
		);
	const suppress = (address, userId = "owner", reason = "bounce") =>
		database.db
			.prepare(
				"INSERT INTO email_suppressions (id, user_id, address, reason, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)",
			)
			.run(`sup_${address}_${userId}`, userId, address, reason);
	return { database, env, sent, queued, rows, list, suppress };
}

const mail = (overrides = {}) => ({
	userId: "owner",
	from: "owner@one.test",
	mailboxId: "mb",
	to: "Friend <friend@x.test>",
	subject: "Hello",
	text: "Hi",
	...overrides,
});

/** A bounce report as most mail servers write it (RFC 3464), returning the original's headers. */
function dsn({ originalId, recipient = "friend@x.test", action = "failed", status = "5.1.1" }) {
	return [
		"From: Mail Delivery System <MAILER-DAEMON@mx.x.test>",
		"To: owner@one.test",
		"Subject: Undelivered Mail Returned to Sender",
		"Message-ID: <report-" + Math.random().toString(36).slice(2) + "@mx.x.test>",
		"MIME-Version: 1.0",
		'Content-Type: multipart/report; report-type=delivery-status; boundary="b1"',
		"",
		"--b1",
		"Content-Type: text/plain",
		"",
		"Your message could not be delivered.",
		"",
		"--b1",
		"Content-Type: message/delivery-status",
		"",
		"Reporting-MTA: dns; mx.x.test",
		"Arrival-Date: Tue, 8 Dec 2026 06:00:00 +0000",
		"",
		`Final-Recipient: rfc822; ${recipient}`,
		`Original-Recipient: rfc822;`,
		`  ${recipient}`,
		`Action: ${action}`,
		`Status: ${status}`,
		"Diagnostic-Code: smtp; 550 5.1.1 No such user",
		"",
		"--b1",
		"Content-Type: text/rfc822-headers",
		"",
		"From: owner@one.test",
		`To: ${recipient}`,
		`Message-ID: <${originalId}>`,
		"Subject: Hello",
		"",
		"--b1--",
		"",
	].join("\r\n");
}

let deliveries = 0;
/** Delivers a raw message to the mailbox as the queue consumer does. */
async function deliver(f, raw, { auth = null } = {}) {
	const bytes = encoder.encode(raw);
	const rawR2Key = `inbound/${Date.now()}-${(deliveries += 1)}.eml`;
	await f.env.BUCKET.put(rawR2Key, bytes);
	const outcome = await m.deliverInboundMessage(f.env, {
		target: { mailboxId: "mb", userId: "owner" },
		from: "",
		to: "owner@one.test",
		rawR2Key,
		raw: bytes.buffer,
		deliveredAddress: "owner@one.test",
		headers: {},
		authenticationResults: auth,
	});
	assert.equal(outcome.delivered, true, JSON.stringify(outcome));
	return outcome.messageId;
}

/** The Message-ID a sent message went out with, without angle brackets, as a report quotes it. */
const sentId = (f, messageId) =>
	f
		.rows("SELECT provider_message_id FROM messages WHERE id = ?", messageId)[0]
		.provider_message_id.replace(/[<>]/g, "");

const part = (type, text) => ({ type, content: encoder.encode(text) });

test("reports: a permanent failure is a bounce, a delay or a temporary failure is not, and a complaint names its reporter", () => {
	const status = [
		"Reporting-MTA: dns; mx.x.test",
		"",
		"Final-Recipient: rfc822; Gone@X.test",
		"Action: failed",
		"Status: 5.1.1 (no such user)",
		"",
		"Final-Recipient: rfc822; later@x.test",
		"Action: delayed",
		"Status: 4.4.1",
		"",
		"Final-Recipient: rfc822; full@x.test",
		"Action: failed",
		"Status: 4.2.2",
		"",
		"Final-Recipient: x400; weird",
		"Action: failed",
		"Status: 5.0.0",
	].join("\r\n");
	const original = "From: owner@one.test\r\nTo: friend@x.test\r\nMessage-ID: <orig@one.test>\r\n\r\nBody";
	assert.deepEqual(
		utils.readReturnedReport([part("message/delivery-status", status), part("message/rfc822", original)]),
		{ originalMessageId: "orig@one.test", addresses: [{ address: "gone@x.test", reason: "bounce", detail: "5.1.1" }] },
	);
	// No report part: an ordinary message with an attached email is not a report.
	assert.equal(utils.readReturnedReport([part("message/rfc822", original)]), null);

	const feedback = (fields) => part("message/feedback-report", fields.join("\r\n"));
	const abuse = ["Feedback-Type: abuse", "User-Agent: Provider/1.0", "Version: 1"];
	assert.deepEqual(
		utils.readReturnedReport([
			feedback([...abuse, "Original-Rcpt-To: <reporter@x.test>"]),
			part("text/rfc822-headers", original),
		]).addresses,
		[{ address: "reporter@x.test", reason: "complaint", detail: "abuse" }],
	);
	// A redacted report counts only when the original went to one address.
	assert.deepEqual(
		utils
			.readReturnedReport([feedback(abuse), part("message/rfc822", original)])
			.addresses.map((entry) => entry.address),
		["friend@x.test"],
	);
	const toTwo = "To: a@x.test, b@x.test\r\nMessage-ID: <orig@one.test>\r\n\r\n";
	assert.deepEqual(utils.readReturnedReport([feedback(abuse), part("message/rfc822", toTwo)]).addresses, []);
	// Only a spam report (abuse) is a complaint; a fraud or virus report is not about the recipient.
	assert.deepEqual(
		utils.readReturnedReport([feedback(["Feedback-Type: virus", "Original-Rcpt-To: a@x.test"])]).addresses,
		[],
	);

	// One report names at most 50 addresses.
	const many = Array.from({ length: 70 }, (_, index) =>
		["", `Final-Recipient: rfc822; r${index}@x.test`, "Action: failed", "Status: 5.1.1"].join("\r\n"),
	);
	const capped = utils.readReturnedReport([
		part("message/delivery-status", ["Reporting-MTA: dns; mx", ...many].join("\r\n")),
	]);
	assert.equal(capped.addresses.length, 50);
});

test("rules: a listed recipient is refused unless confirmed, compared without its name or case", () => {
	const listed = new Set(["gone@x.test"]);
	assert.deepEqual(utils.refusedRecipients(["Gone <GONE@x.test>", "ok@x.test", "gone@x.test"], listed), [
		"gone@x.test",
	]);
	assert.deepEqual(utils.refusedRecipients(["gone@x.test"], listed, ["Gone@X.test"]), []);
	const error = new utils.SuppressedRecipientError(["gone@x.test"]);
	assert.deepEqual(utils.suppressedRecipientBody(error), {
		error: error.message,
		code: "SUPPRESSED_RECIPIENT",
		addresses: ["gone@x.test"],
	});
	assert.match(utils.suppressedAtDeliveryMessage(["gone@x.test"]), /^Not sent: gone@x\.test/);
	assert.equal(utils.suppressionAddress("no address"), null);
});

test("Send anyway keeps every address confirmed before, so two listed addresses cannot take turns", () => {
	const { composer } = m;
	assert.equal(composer.suppressedAddresses(409, { code: "OTHER", addresses: ["a@x.test"] }), null);
	const first = composer.suppressedAddresses(409, { code: "SUPPRESSED_RECIPIENT", addresses: ["a@x.test"] });
	assert.deepEqual(composer.withConfirmed(undefined, first), ["a@x.test"]);
	// B became listed before the retry was checked: A stays confirmed.
	assert.deepEqual(composer.withConfirmed(["a@x.test"], ["b@x.test", "a@x.test"]), ["a@x.test", "b@x.test"]);
});

test("a send to a listed address is refused before anything is stored, and goes out once the user confirms it", async (t) => {
	const f = await fixture(t);
	f.suppress("friend@x.test");
	await assert.rejects(m.sendEmail(f.env, mail({ cc: "other@x.test" })), (error) => {
		assert.ok(error instanceof utils.SuppressedRecipientError);
		assert.deepEqual(error.addresses, ["friend@x.test"]);
		return true;
	});
	assert.equal(f.rows("SELECT id FROM messages").length, 0);
	assert.equal(f.sent.length, 0);

	await m.sendEmail(f.env, mail({ confirmedSuppressed: ["friend@x.test"] }));
	assert.equal(f.sent.length, 1);
	// The list is the sender's own: a teammate's send from the same mailbox is not refused.
	await m.sendEmail(f.env, mail({ userId: "mate" }));
	assert.equal(f.sent.length, 2);
});

test("a scheduled send to an address that bounced meanwhile is refused at delivery, with the reason on the job", async (t) => {
	const f = await fixture(t);
	const later = new Date(Date.now() + 60 * 60_000).toISOString();
	const scheduled = await m.sendEmail(f.env, mail({ scheduledAt: later }));
	assert.equal(scheduled.scheduled, true);
	f.suppress("friend@x.test");
	const message = f.queued.find((body) => body.messageId === scheduled.messageId);
	await assert.rejects(
		m.processOutboundQueue(f.env, { ...message, scheduledAt: new Date(Date.now() - 1_000).toISOString() }),
	);
	assert.equal(f.sent.length, 0);
	assert.equal(f.rows("SELECT status FROM messages WHERE id = ?", scheduled.messageId)[0].status, "failed");
	assert.match(
		f.rows("SELECT error FROM outbound_jobs WHERE message_id = ?", scheduled.messageId)[0].error,
		/^Not sent: friend@x\.test/,
	);

	// Confirmed when it was sent, it is delivered.
	const confirmed = await m.sendEmail(f.env, mail({ scheduledAt: later, confirmedSuppressed: ["friend@x.test"] }));
	const next = f.queued.find((body) => body.messageId === confirmed.messageId);
	await m.processOutboundQueue(f.env, { ...next, scheduledAt: new Date(Date.now() - 1_000).toISOString() });
	assert.equal(f.sent.length, 1);
});

test("no auto-reply goes to a listed address", async (t) => {
	const f = await fixture(t);
	f.database.db.exec("UPDATE mailboxes SET auto_reply_enabled = 1, auto_reply_body = 'Away' WHERE id = 'mb'");
	f.suppress("friend@x.test");
	const reply = (fromAddress) =>
		m.sendMailboxAutoReply(f.env, {
			userId: "owner",
			mailboxId: "mb",
			fromAddress,
			deliveredAddress: "owner@one.test",
		});
	await reply("friend@x.test");
	assert.equal(f.sent.length, 0);
	await reply("someone@x.test");
	assert.equal(f.sent.length, 1);
});

test("a returned message puts the address on the sender's list, and only a genuine one", async (t) => {
	const f = await fixture(t);
	const { messageId } = await m.sendEmail(f.env, mail({ userId: "mate", to: "friend@x.test", cc: "copy@x.test" }));
	const originalId = sentId(f, messageId);

	// A delay, and a bounce for an address the message did not go to, change nothing.
	await deliver(f, dsn({ originalId, action: "delayed", status: "4.4.1" }));
	await deliver(f, dsn({ originalId, recipient: "stranger@x.test" }));
	// A report about a message this mailbox never sent, and one whose From fails DMARC, change nothing either.
	await deliver(f, dsn({ originalId: "unknown@one.test" }));
	await deliver(f, dsn({ originalId }), {
		auth: "mx.cloudflare.net; spf=fail smtp.mailfrom=x.test; dmarc=fail header.from=x.test",
	});
	assert.deepEqual(f.list("mate"), []);

	// The bounce lands on the list of the user who sent the message, not the mailbox owner's.
	const report = await deliver(f, dsn({ originalId }));
	assert.deepEqual(f.list("mate"), [{ address: "friend@x.test", reason: "bounce", detail: "5.1.1", report_count: 1 }]);
	assert.deepEqual(f.list("owner"), []);
	assert.equal(f.rows("SELECT report_message_id FROM email_suppressions")[0].report_message_id, report);

	// A second report counts; a complaint outweighs the bounce and a later bounce never turns it back.
	await deliver(f, dsn({ originalId }));
	await m.recordReturnedMail(
		f.env,
		"mb",
		{ authenticationResults: null },
		{
			attachments: [
				part("message/feedback-report", "Feedback-Type: abuse\r\nOriginal-Rcpt-To: friend@x.test"),
				part("message/rfc822", `To: friend@x.test\r\nMessage-ID: <${originalId}>\r\n\r\n`),
			],
		},
		{ id: report, status: "received", fromAddr: "fbl@x.test" },
	);
	await deliver(f, dsn({ originalId, status: "5.2.1" }));
	assert.deepEqual(f.list("mate"), [
		{ address: "friend@x.test", reason: "complaint", detail: "abuse", report_count: 4 },
	]);
	assert.deepEqual(
		await m.listedAddresses(f.env, "mate", ["Friend <FRIEND@x.test>", "copy@x.test"]),
		new Set(["friend@x.test"]),
	);
});

test("a report judged spam, or about mail older than 30 days, is not counted", async (t) => {
	const f = await fixture(t);
	const { messageId } = await m.sendEmail(f.env, mail({ to: "friend@x.test" }));
	const originalId = sentId(f, messageId);
	const parts = [
		part(
			"message/delivery-status",
			"Reporting-MTA: dns; mx\r\n\r\nFinal-Recipient: rfc822; friend@x.test\r\nAction: failed\r\nStatus: 5.1.1",
		),
		part("text/rfc822-headers", `Message-ID: <${originalId}>\r\n`),
	];
	const returned = (overrides) =>
		m.recordReturnedMail(
			f.env,
			"mb",
			{ authenticationResults: null },
			{ attachments: parts },
			{ id: null, status: "received", fromAddr: "mailer-daemon@mx.x.test", ...overrides },
		);
	assert.deepEqual(await returned({ status: "spam" }), []);
	// Judged spam but filed in Trash by a rule: the verdict counts, not where it was put.
	assert.deepEqual(await returned({ status: "trash", spamVerdict: "spam" }), []);
	assert.deepEqual(await returned({ now: new Date(Date.now() + 31 * DAY) }), []);
	assert.deepEqual(await returned({ status: "trash", spamVerdict: "ham" }), ["friend@x.test"]);
});

test("the 30 days count from the send, so a message scheduled long before it went out still counts", async (t) => {
	const f = await fixture(t);
	const { messageId } = await m.sendEmail(f.env, mail({ to: "friend@x.test" }));
	const originalId = sentId(f, messageId);
	const seconds = (ms) => Math.floor(ms / 1000);
	// Scheduled 40 days ago, delivered just now.
	f.database.db
		.prepare("UPDATE messages SET created_at = ? WHERE id = ?")
		.run(seconds(Date.now() - 40 * DAY), messageId);
	const returned = () =>
		m.recordReturnedMail(
			f.env,
			"mb",
			{ authenticationResults: null },
			{
				attachments: [
					part(
						"message/delivery-status",
						"Reporting-MTA: dns; mx\r\n\r\nFinal-Recipient: rfc822; friend@x.test\r\nAction: failed\r\nStatus: 5.1.1",
					),
					part("text/rfc822-headers", `Message-ID: <${originalId}>\r\n`),
				],
			},
			{ id: null, status: "received", fromAddr: "mailer-daemon@mx.x.test" },
		);
	assert.equal(f.rows("SELECT status FROM outbound_jobs WHERE message_id = ?", messageId)[0].status, "sent");
	assert.deepEqual(await returned(), ["friend@x.test"]);
	f.database.db.exec("DELETE FROM email_suppressions");
	// Delivered more than 30 days ago too: too old.
	f.database.db
		.prepare("UPDATE outbound_jobs SET updated_at = ? WHERE message_id = ?")
		.run(seconds(Date.now() - 35 * DAY), messageId);
	assert.deepEqual(await returned(), []);
});

test("a complaint that names nobody counts only when the original went to one address, Bcc included", async (t) => {
	const f = await fixture(t);
	const complaint = (originalId, to) =>
		m.recordReturnedMail(
			f.env,
			"mb",
			{ authenticationResults: null },
			{
				attachments: [
					part("message/feedback-report", "Feedback-Type: abuse\r\nVersion: 1"),
					// The returned headers never show Bcc.
					part("text/rfc822-headers", `To: ${to}\r\nMessage-ID: <${originalId}>\r\n`),
				],
			},
			{ id: null, status: "received", fromAddr: "fbl@x.test" },
		);
	const withBcc = await m.sendEmail(f.env, mail({ to: "visible@x.test", bcc: "hidden@x.test" }));
	assert.deepEqual(await complaint(sentId(f, withBcc.messageId), "visible@x.test"), []);
	const alone = await m.sendEmail(f.env, mail({ to: "visible@x.test" }));
	assert.deepEqual(await complaint(sentId(f, alone.messageId), "visible@x.test"), ["visible@x.test"]);
});

test("a bounce that returns a whole large message is read from the original's headers", () => {
	const status =
		"Reporting-MTA: dns; mx\r\n\r\nFinal-Recipient: rfc822; friend@x.test\r\nAction: failed\r\nStatus: 5.1.1";
	const body = "x".repeat(200 * 1024);
	const original = `From: owner@one.test\r\nTo: friend@x.test\r\nMessage-ID: <big@one.test>\r\n\r\n${body}`;
	const report = utils.readReturnedReport([part("message/delivery-status", status), part("message/rfc822", original)]);
	assert.equal(report.originalMessageId, "big@one.test");
	assert.deepEqual(
		report.addresses.map((entry) => entry.address),
		["friend@x.test"],
	);
	// Headers cut off by the limit lose their unfinished last line rather than a part of a Message-ID.
	const longHeaders = `X-Filler: ${"y".repeat(64 * 1024 - 40)}\r\nMessage-ID: <cut-here@one.test>\r\n\r\n${body}`;
	assert.equal(
		utils.readReturnedReport([part("message/delivery-status", status), part("message/rfc822", longHeaders)])
			.originalMessageId,
		null,
	);
});

test("modules ask which guests are listed before they save, for the acting user only", async (t) => {
	const f = await fixture(t);
	f.suppress("friend@x.test");
	const ctx = (userId) => ({ viewer: { userId, role: "admin", isPrimaryAdmin: true } });
	assert.deepEqual(
		await m.listedModuleRecipients(f.env, ctx("owner"), ["Friend <FRIEND@x.test>", "ok@x.test", "friend@x.test"]),
		["friend@x.test"],
	);
	assert.deepEqual(await m.listedModuleRecipients(f.env, ctx("mate"), ["friend@x.test"]), []);
	assert.deepEqual(await m.listedModuleRecipients(f.env, { viewer: null }, ["friend@x.test"]), []);
});

test("a report counts only in the mailbox that sent the original, and only for mail that went out", async (t) => {
	const f = await fixture(t);
	f.database.db.exec(`
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb2', 'owner', 'one', 'other', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, provider_message_id, from_addr, to_addr, subject, status, created_at)
			VALUES ('in-1', 'owner', 'mb', 'inbound', '<inbound-1@x.test>', 'friend@x.test', 'friend@x.test', 'Hi', 'received', ${Date.now()});
	`);
	const { messageId } = await m.sendEmail(f.env, mail({ to: "friend@x.test" }));
	const report = (originalId) => [
		part(
			"message/delivery-status",
			"Reporting-MTA: dns; mx\r\n\r\nFinal-Recipient: rfc822; friend@x.test\r\nAction: failed\r\nStatus: 5.1.1",
		),
		part("text/rfc822-headers", `Message-ID: <${originalId}>\r\n`),
	];
	const returned = (mailboxId, originalId) =>
		m.recordReturnedMail(
			f.env,
			mailboxId,
			{ authenticationResults: null },
			{ attachments: report(originalId) },
			{ id: null, status: "received", fromAddr: "mailer-daemon@mx.x.test" },
		);
	// Another mailbox cannot speak for mail this one sent, even of the same owner.
	assert.deepEqual(await returned("mb2", sentId(f, messageId)), []);
	// A report naming a message that came in (whose recipients include the address) counts for nothing.
	assert.deepEqual(await returned("mb", "inbound-1@x.test"), []);
	assert.deepEqual(f.list(), []);
	assert.deepEqual(await returned("mb", sentId(f, messageId)), ["friend@x.test"]);
});

test("removing an address takes it off the user's own list only", async (t) => {
	const f = await fixture(t);
	f.suppress("friend@x.test", "owner");
	f.suppress("friend@x.test", "mate");
	const { suppressions } = await m.listSuppressions(f.env, "owner");
	assert.equal(suppressions.length, 1);
	assert.equal(await m.removeSuppression(f.env, "mate", suppressions[0].id), null);
	assert.equal(await m.removeSuppression(f.env, "owner", suppressions[0].id), "friend@x.test");
	assert.deepEqual(f.list("owner"), []);
	assert.equal(f.list("mate").length, 1);
});

test("before migration 0116 the list is empty, sends go out and returned mail is not recorded", async (t) => {
	const f = await fixture(t);
	const { messageId } = await m.sendEmail(f.env, mail());
	f.database.db.exec("DROP TABLE email_suppressions");
	assert.deepEqual(await m.listSuppressions(f.env, "owner"), { suppressions: [], migrationPending: true });
	await m.sendEmail(f.env, mail());
	assert.equal(f.sent.length, 2);
	await deliver(f, dsn({ originalId: sentId(f, messageId) }));
	await assert.rejects(m.removeSuppression(f.env, "owner", "sup_x"), m.SuppressionsUnavailableError);
});

test("an AI draft approved for a listed address is not stuck: the approval reopens, and Send anyway sends it", async (t) => {
	const f = await fixture(t);
	f.suppress("friend@x.test");
	f.database.db.exec(`
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, created_at)
			VALUES ('draft-1', 'owner', 'mb', 'outbound', 'owner@one.test', 'Friend <friend@x.test>', 'Hello', 'Hi there', 'draft', 1);
		INSERT INTO agent_draft_metadata (draft_id, mailbox_id, origin, revision, created_at) VALUES ('draft-1', 'mb', 'chat', 1, 1);
	`);
	const user = { id: "owner", email: "owner@one.test", role: "admin" };
	const status = (id) => f.rows("SELECT status FROM agent_send_approvals WHERE id = ?", id)[0].status;

	// The review names the listed address up front.
	const review = await m.requestAgentSend(f.env, user, "draft-1", 1);
	assert.deepEqual(review.suppressedRecipients, ["friend@x.test"]);
	assert.deepEqual((await m.getAgentSendRequest(f.env, user, review.approvalId)).suppressedRecipients, [
		"friend@x.test",
	]);

	// Confirming without the address is refused before anything is sent, and the approval is open again.
	await assert.rejects(
		m.confirmAgentSend(f.env, user, review.approvalId),
		(error) => error instanceof utils.SuppressedRecipientError && error.addresses[0] === "friend@x.test",
	);
	assert.equal(status(review.approvalId), "pending");
	assert.equal(f.sent.length, 0);
	// A new review is not refused as a delivery awaiting reconciliation.
	const again = await m.requestAgentSend(f.env, user, "draft-1", 1);
	assert.equal(again.status, "pending_approval");

	const sent = await m.confirmAgentSend(f.env, user, review.approvalId, undefined, ["friend@x.test"]);
	assert.equal(sent.status, "sent");
	assert.equal(status(review.approvalId), "sent");
	assert.equal(f.sent.length, 1);
});
