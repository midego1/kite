import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { fakeCloudflareZones } from "./support/fake-cloudflare-zones.mjs";
import { copyMigrationsBefore, migrationsDir } from "./support/module-database.mjs";
import { root } from "./support/modules-bundle.mjs";

const directory = makeBundleDirectory("kite-domain-switch-");
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export { getDb } from "./src/db/index.ts";
			export { PATCH as patchDomain } from "./src/app/api/domains/[id]/route.ts";
			export { GET as readImpact } from "./src/app/api/domains/[id]/switch/route.ts";
			export { POST as testResend } from "./src/app/api/domains/[id]/resend/route.ts";
			export { GET as listMailboxes } from "./src/app/api/mailboxes/route.ts";
			export { POST as addAlias } from "./src/app/api/mailboxes/[id]/aliases/route.ts";
			export { GET as readActivity } from "./src/app/api/activity/route.ts";
			export { sendEmail, processOutboundQueue } from "./src/lib/email/send.ts";
			export { getOutboundProviderConfig } from "./src/lib/email/outbound-provider.ts";
			export { getAuthorizedSenderAddress } from "./src/lib/email/sender.ts";
			export { sendSystemEmail } from "./src/lib/email/system-mail.ts";
			export { resolveInboundAddress } from "./src/lib/email/routing.ts";
			export { resolveIncomingMail, isUnknownRecipient } from "./src/lib/email/incoming.ts";
			export { intakeIncomingMail } from "./src/lib/email/intake.ts";
			export { processInboundMessage } from "./src/lib/email/inbound.ts";
			export { ensureMailboxDomainRouting, removeMailboxDomainRouting, getMailboxDomainAddresses } from "./src/lib/mailboxes/domain-addresses.ts";
			export { listSwitchedOffDomains } from "./src/lib/domains/switched-off.ts";
			export { getSendErrorStatus } from "./src/app/api/send/error-utils.ts";
			export { exportDatabaseRecords, restoreDatabaseRecords } from "./src/lib/backups/export.ts";
		`,
		resolveDir: root,
		sourcefile: "domain-switch-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	// A wide slice of the app: kept out of the coverage of utility files it only passes through.
	sourcemap: false,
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
	logLevel: "silent",
});
const kite = await import(pathToFileURL(join(directory, "entry.mjs")).href);
const beforeSwitch = copyMigrationsBefore(directory, 123);

function memoryBucket() {
	const files = new Map();
	const object = (key) => {
		const bytes = files.get(key);
		const body = { key, size: bytes.byteLength, etag: "etag", customMetadata: {}, httpMetadata: {} };
		return { ...body, arrayBuffer: async () => bytes.slice(0), text: async () => new TextDecoder().decode(bytes) };
	};
	return {
		files,
		get: async (key) => (files.has(key) ? object(key) : null),
		head: async (key) => (files.has(key) ? object(key) : null),
		put: async (key, value) => {
			files.set(key, typeof value === "string" ? new TextEncoder().encode(value).buffer : value);
			return object(key);
		},
		delete: async (keys) => void [keys].flat().forEach((key) => files.delete(key)),
		list: async () => ({ objects: [], truncated: false }),
	};
}

/**
 * Two domains of one owner: example.com (on Cloudflare) and example.net. `hello` is on the first and answers on all of
 * them, `other` is on the second with an alias on the first.
 */
async function install(t, { migrations = migrationsDir } = {}) {
	const database = new kite.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await kite.applyMigrations(database, migrations);
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, can_manage_domains, can_manage_mailboxes, reset_email, created_at) VALUES
			('owner', 'hello@example.com', 'hash', 'Owner', 'admin', 1, 1, 1, 'owner@outside.test', 1),
			('member', 'member@example.net', 'hash', 'Member', 'user', 0, 0, 0, 'Back Up <me@example.com>', 1),
			('sub', 'sub@example.net', 'hash', 'Sub', 'user', 0, 0, 0, 'me@mail.example.com', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, sending_enabled, receiving_provider, routing_enabled, created_at) VALUES
			('com', 'owner', 'example.com', 'zone-com', 'active', 'cloudflare', 1, 'cloudflare', 1, 1),
			('net', 'owner', 'example.net', 'zone-net', 'active', 'cloudflare', 1, 'cloudflare', 1, 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, display_name, type, use_all_domains, created_at) VALUES
			('hello', 'owner', 'com', 'hello', 'Hello', 'personal', 1, 1),
			('other', 'owner', 'net', 'other', 'Other', 'shared', 0, 2);
		INSERT INTO mailbox_aliases (id, mailbox_id, domain_id, local_part, created_at) VALUES ('alias-1', 'other', 'com', 'sales', 1);
	`);
	const sent = [];
	const queues = { outbound: [], inbound: [] };
	const env = {
		DB: database,
		CF_TOKEN: "secret-token-value",
		BUCKET: memoryBucket(),
		EMAIL: {
			send: async (message) => {
				sent.push(message);
				return { messageId: `<sent-${sent.length}@example.com>` };
			},
		},
		OUTBOUND_QUEUE: { send: async (body) => void queues.outbound.push(body) },
		INBOUND_QUEUE: { send: async (body) => void queues.inbound.push(body) },
		AGENT_QUEUE: { send: async () => {} },
	};
	globalThis.__kiteNodeEnv = env;
	t.after(() => delete globalThis.__kiteNodeEnv);
	async function call(route, { who = "owner", method = "GET", body, id = "com" } = {}) {
		const response = await route(
			new Request("https://kite.test/api/domains/com", {
				method,
				headers: {
					Origin: "https://kite.test",
					"Content-Type": "application/json",
					Authorization: `Bearer ${await kite.createSession(env, who)}`,
				},
				body: body ? JSON.stringify(body) : undefined,
			}),
			{ params: Promise.resolve({ id }) },
		);
		return { status: response.status, body: await response.json() };
	}
	const turn = (enabled, options) => call(kite.patchDomain, { method: "PATCH", body: { enabled }, ...options });
	const row = (sql, ...values) => database.db.prepare(sql).get(...values);
	const send = (input) =>
		kite.sendEmail(env, {
			userId: "owner",
			mailboxId: "hello",
			from: "hello@example.com",
			to: "sam@outside.test",
			subject: "Hi",
			text: "Hello",
			...input,
		});
	return { env, database, db: kite.getDb(env), call, turn, row, send, sent, queues };
}

const OFF = /^example\.com is switched off\./;

function logged(t) {
	const lines = [];
	for (const level of ["log", "info", "warn", "error"]) {
		const real = console[level];
		console[level] = (...parts) => void lines.push(parts.map((part) => String(part?.stack ?? part)).join(" "));
		t.after(() => void (console[level] = real));
	}
	return lines;
}

test("the switch is for those who manage the domain, and changes nothing but itself", async (t) => {
	const kit = await install(t);
	const cloudflare = fakeCloudflareZones(t);
	const before = kit.row("SELECT * FROM domains WHERE id = 'com'");
	assert.equal((await kit.turn(false, { who: "member" })).status, 403);
	assert.equal((await kit.turn(false, { id: "unknown" })).status, 404);
	for (const body of [{}, { enabled: "no" }, { enabled: false, dnsSkipped: true }, { enabled: false, hostname: "x" }])
		assert.equal((await kit.call(kite.patchDomain, { method: "PATCH", body })).status, 400);
	assert.equal(kit.row("SELECT disabled_at FROM domains WHERE id = 'com'").disabled_at, null);

	const answer = await kit.turn(false);
	assert.equal(answer.status, 200);
	assert.deepEqual(answer.body.unroutedAddresses, []);
	const after = kit.row("SELECT * FROM domains WHERE id = 'com'");
	assert.ok(Math.abs(after.disabled_at - Date.now() / 1000) < 5);
	assert.equal(new Date(answer.body.domain.disabledAt).getTime(), after.disabled_at * 1000);
	assert.deepEqual({ ...after, disabled_at: null }, before);
	assert.deepEqual(cloudflare.calls, [], "off asks Cloudflare nothing");

	// Again changes nothing, the time included.
	kit.database.db.exec("UPDATE domains SET disabled_at = 1000 WHERE id = 'com'");
	assert.equal((await kit.turn(false)).body.domain.disabledAt, new Date(1_000_000).toISOString());
	assert.equal(kit.row("SELECT disabled_at FROM domains WHERE id = 'com'").disabled_at, 1000);
});

test("each real change is one line in the activity log", async (t) => {
	const kit = await install(t);
	fakeCloudflareZones(t, { zones: [{ id: "zone-com", name: "example.com", status: "active" }] });
	for (const enabled of [true, false, false, true, true]) await kit.turn(enabled);
	const { body } = await kit.call(kite.readActivity);
	assert.deepEqual(body.activities.map(({ label, summary, actorEmail }) => [label, summary, actorEmail]).sort(), [
		["Domain off", "Switched example.com off", "hello@example.com"],
		["Domain on", "Switched example.com on", "hello@example.com"],
	]);
});

test("sending is refused before anything is stored, and works again once it is on", async (t) => {
	const kit = await install(t);
	fakeCloudflareZones(t);
	await kit.turn(false);
	const refusal = await kit.send().catch((error) => error);
	assert.match(refusal.message, OFF);
	assert.equal(kite.getSendErrorStatus(refusal.message), 403);
	assert.equal(kit.row("SELECT count(*) AS n FROM messages").n, 0);
	assert.equal(kit.sent.length, 0);
	await kit.send({ from: "hello@example.net" });
	assert.equal(kit.sent.length, 1, "another domain of the same mailbox still sends");
	// A draft can still be written from the address.
	assert.ok(
		await kite.getAuthorizedSenderAddress(kit.env, { userId: "owner", mailboxId: "hello", from: "hello@example.com" }),
	);
	await kit.turn(true);
	await kit.send();
	assert.equal(kit.sent.length, 2);
});

test("a scheduled message fails at its time with the reason, and is not sent later by itself", async (t) => {
	const kit = await install(t);
	fakeCloudflareZones(t);
	const { messageId } = await kit.send({ scheduledAt: new Date(Date.now() + 3_600_000).toISOString() });
	const impact = (await kit.call(kite.readImpact)).body;
	assert.equal(impact.waitingMessages, 1);
	await kit.turn(false);
	const payload = { ...kit.queues.outbound[0], scheduledAt: new Date(1000).toISOString() };
	await kite.processOutboundQueue(kit.env, payload).catch(() => undefined);
	assert.equal(kit.row("SELECT status FROM messages WHERE id = ?", messageId).status, "failed");
	const job = kit.row("SELECT status, error FROM outbound_jobs WHERE message_id = ?", messageId);
	assert.equal(job.status, "failed");
	assert.match(job.error, OFF);
	await kit.turn(true);
	await kite.processOutboundQueue(kit.env, payload).catch(() => undefined);
	assert.equal(kit.sent.length, 0);
});

test("a connected account's address is refused only when its own domain is off", async (t) => {
	const kit = await install(t);
	fakeCloudflareZones(t);
	await kit.turn(false);
	const account = { accountId: "acc", userId: "owner", messageId: "m", attempt: 1 };
	await assert.rejects(kite.getOutboundProviderConfig(kit.env, "Me <me@example.com>", account), { message: OFF });
	for (const address of ["me@mail.example.com", "me@outside.test", "me@example.net"])
		assert.equal((await kite.getOutboundProviderConfig(kit.env, address, account)).provider, "smtp", address);
});

test("a subdomain with a row of its own has its own switch; one without a row cannot send or receive", async (t) => {
	const kit = await install(t);
	fakeCloudflareZones(t);
	kit.database.db.exec(`
		INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, receiving_provider, created_at) VALUES
			('sub', 'owner', 'mail.example.com', 'zone-com', 'active', 'cloudflare', 'cloudflare', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('onsub', 'owner', 'sub', 'info', 'shared', 3);
	`);
	await kit.turn(false);
	assert.equal((await kite.resolveInboundAddress(kit.db, "info@mail.example.com")).action, "store");
	assert.equal((await kite.getOutboundProviderConfig(kit.env, "info@mail.example.com")).provider, "cloudflare");
	assert.equal(await kite.resolveInboundAddress(kit.db, "info@other.example.com"), null);
	await assert.rejects(kite.getOutboundProviderConfig(kit.env, "info@other.example.com"), /Sending is not set up/);
	await kit.turn(true);
	await kit.turn(false, { id: "sub" });
	assert.equal((await kite.resolveInboundAddress(kit.db, "info@mail.example.com")).action, "reject");
	assert.equal((await kite.resolveInboundAddress(kit.db, "hello@example.com")).action, "store");
});

test("all mail for it is refused before rules, mailboxes, aliases and the catch-all", async (t) => {
	const kit = await install(t);
	fakeCloudflareZones(t);
	kit.database.db.exec(`
		INSERT INTO routing_rules (id, user_id, domain_id, mailbox_id, scope, action, pattern, match_field, match_operator, match_value, forward_to, reject_reason, enabled, priority, created_at) VALUES
			('block', 'owner', 'com', NULL, 'domain', 'reject', '*', 'sender', 'exact', 'spam@outside.test', NULL, 'Blocked by rule', 1, 5, 1),
			('all', 'owner', 'com', 'other', 'domain', 'store', '*', 'recipient', 'contains', '*', NULL, NULL, 1, 0, 1);
	`);
	const at = (to, from) => kite.resolveIncomingMail(kit.env, from ?? "sam@outside.test", to);
	assert.equal((await at("anything@example.com")).action, "store");
	assert.equal(await kite.isUnknownRecipient(kit.env, "hello@example.com"), false);
	await kit.turn(false);
	for (const to of ["hello@example.com", "hello+tag@example.com", "sales@example.com", "anything@example.com"]) {
		const decision = await at(to);
		assert.equal(decision.action, "reject", to);
		assert.equal(decision.rejectReason, "This domain does not accept mail");
		assert.equal(await kite.isUnknownRecipient(kit.env, to), true, to);
	}
	assert.equal((await at("hello@example.com", "spam@outside.test")).rejectReason, "This domain does not accept mail");
	assert.equal(kit.row("SELECT match_count FROM routing_rules WHERE id = 'block'").match_count, 0);
	assert.equal((await at("hello@example.net")).action, "store");
	await kit.turn(true);
	assert.equal((await at("hello@example.com")).mailbox.mailboxId, "hello");
	assert.equal(await kite.isUnknownRecipient(kit.env, "hello@example.com"), false);
});

const mime = new TextEncoder().encode(
	"From: Sam <sam@outside.test>\r\nTo: hello@example.com\r\nSubject: Hi\r\nMessage-ID: <one@outside.test>\r\n\r\nHello\r\n",
).buffer;

test("mail let in before the switch is still delivered; later mail on the queue is not", async (t) => {
	const kit = await install(t);
	fakeCloudflareZones(t);
	logged(t);
	const input = { from: "sam@outside.test", to: "hello@example.com", raw: mime, headers: {} };
	assert.equal((await kite.intakeIncomingMail(kit.env, input, {})).action, "store");
	const [early] = kit.queues.inbound;
	await kit.turn(false);

	const refused = [];
	const result = await kite.intakeIncomingMail(kit.env, input, { reject: (reason) => void refused.push(reason) });
	assert.equal(result.action, "reject");
	assert.deepEqual(refused, ["This domain does not accept mail"]);

	const key = `inbound/${Date.now() + 120_000}-late.eml`;
	await kit.env.BUCKET.put(key, mime);
	await kite.processInboundMessage(kit.env, { ...early, rawR2Key: key });
	assert.equal(kit.row("SELECT count(*) AS n FROM messages").n, 0);
	assert.equal(kit.env.BUCKET.files.has(key), false);

	await kite.processInboundMessage(kit.env, early);
	assert.equal(kit.row("SELECT mailbox_id FROM messages").mailbox_id, "hello");
});

test("system mail goes out from another domain, and with none left is refused and logged without addresses", async (t) => {
	const kit = await install(t);
	fakeCloudflareZones(t);
	const lines = logged(t);
	const mail = { to: "private@outside.test", subject: "Reset", text: "Link" };
	const impact = (await kit.call(kite.readImpact)).body;
	assert.deepEqual([impact.sendsSystemMail, impact.onlySystemSender], [true, false]);
	assert.equal(impact.recoveryAddresses, 1, "a subdomain's address is not counted");
	await kit.turn(false);
	assert.equal(await kite.sendSystemEmail(kit.env, mail), true);
	assert.match(kit.sent[0].from, /other@example\.net/);
	assert.equal(await kite.sendSystemEmail(kit.env, { ...mail, hostname: "example.com" }), false);

	const second = (await kit.call(kite.readImpact, { id: "net" })).body;
	assert.deepEqual([second.sendsSystemMail, second.onlySystemSender], [true, true]);
	await kit.turn(false, { id: "net" });
	lines.length = 0;
	assert.equal(await kite.sendSystemEmail(kit.env, mail), false);
	assert.equal(kit.sent.length, 1);
	assert.equal(lines.filter((line) => line.includes("system_mail.domain_switched_off")).length, 1);
	assert.doesNotMatch(lines.join("\n"), /@/);
	const testMail = await kit.call(kite.testResend, { method: "POST", body: { action: "test" } });
	assert.equal(testMail.status, 409);
	assert.match(testMail.body.error, OFF);
});

const ruleAddresses = (cloudflare) =>
	cloudflare.calls.filter(({ method }) => method === "POST").map(({ body }) => body.matchers[0].value);
const workerRule = (id, address) => ({
	id,
	enabled: true,
	actions: [{ type: "worker", value: ["kite"] }],
	matchers: [{ type: "literal", field: "to", value: address }],
});
const zones = [
	{ id: "zone-com", name: "example.com", status: "active" },
	{ id: "zone-net", name: "example.net", status: "active" },
];

test("a domain that is off gets no rules and is no From; on again it gets the rules it missed", async (t) => {
	const kit = await install(t);
	const cloudflare = fakeCloudflareZones(t, { zones, rules: [workerRule("r1", "hello@example.com")] });
	await kit.turn(false);
	const hello = { id: "hello", domainId: "com", localPart: "hello", useAllDomains: true };
	await kite.ensureMailboxDomainRouting(kit.env, kit.db, hello);
	assert.deepEqual(ruleAddresses(cloudflare), ["hello@example.net"]);
	const alias = await kit.call(kite.addAlias, {
		method: "POST",
		id: "other",
		body: { domainId: "com", localPart: "orders" },
	});
	assert.equal(alias.status, 200, JSON.stringify(alias.body));
	assert.deepEqual(ruleAddresses(cloudflare), ["hello@example.net"]);

	const { mailboxes } = (await kit.call(kite.listMailboxes)).body;
	const of = (id) => mailboxes.find((mailbox) => mailbox.id === id);
	assert.deepEqual(of("hello").senderAddresses, ["hello@example.net"]);
	assert.deepEqual(of("hello").switchedOffAddresses, ["hello@example.com"]);
	assert.deepEqual(of("other").senderAddresses, ["other@example.net"]);

	assert.deepEqual((await kit.turn(true)).body.unroutedAddresses, []);
	assert.deepEqual(ruleAddresses(cloudflare).slice(1).sort(), ["orders@example.com", "sales@example.com"]);
	assert.equal(
		"switchedOffAddresses" in (await kit.call(kite.listMailboxes)).body.mailboxes[0],
		false,
		"nothing extra while every domain is on",
	);
});

test("switching on makes no second rule for an address whose mail a rule sends elsewhere, and names it", async (t) => {
	const kit = await install(t);
	const forward = {
		...workerRule("r2", "sales@example.com"),
		actions: [{ type: "forward", value: ["team@outside.test"] }],
	};
	const rules = [workerRule("r1", "hello@example.com"), forward];
	const cloudflare = fakeCloudflareZones(t, { zones, rules });
	await kit.turn(false);
	const { body } = await kit.turn(true);
	assert.deepEqual(body.keptAddresses, ["sales@example.com"]);
	assert.deepEqual(body.unroutedAddresses, []);
	assert.deepEqual(ruleAddresses(cloudflare), []);
});

test("removing a mailbox removes its rules on a domain that is off too", async (t) => {
	const kit = await install(t);
	const rules = [workerRule("r1", "hello@example.com"), workerRule("r2", "hello@example.net")];
	const cloudflare = fakeCloudflareZones(t, { zones, rules });
	await kit.turn(false);
	const hello = { id: "hello", domainId: "com", localPart: "hello", useAllDomains: true };
	await kite.removeMailboxDomainRouting(kit.env, kit.db, hello);
	const deleted = cloudflare.calls.filter(({ method }) => method === "DELETE").map(({ path }) => path);
	assert.deepEqual(deleted.sort(), [
		"/zones/zone-com/email/routing/rules/r1",
		"/zones/zone-net/email/routing/rules/r2",
	]);
});

test("the domain is on even when Cloudflare cannot be asked, and the addresses are named", async (t) => {
	const kit = await install(t);
	logged(t);
	const cloudflare = fakeCloudflareZones(t, { zones, rules: [workerRule("r1", "hello@example.com")] });
	const refuse = Response.json.bind(Response, { success: false, errors: [{ code: 1, message: "down" }] });
	await kit.turn(false);
	cloudflare.before = ({ method }) => (method === "POST" ? refuse({ status: 500 }) : undefined);
	assert.deepEqual((await kit.turn(true)).body.unroutedAddresses, ["sales@example.com"]);
	await kit.turn(false);
	cloudflare.before = () => refuse({ status: 500 });
	const answer = await kit.turn(true);
	assert.equal(answer.status, 200);
	assert.equal(answer.body.domain.disabledAt, null);
	assert.deepEqual(answer.body.unroutedAddresses.sort(), ["hello@example.com", "sales@example.com"]);
});

test("before the migration everything works as it did, and the switch says what is needed", async (t) => {
	const kit = await install(t, { migrations: beforeSwitch });
	fakeCloudflareZones(t, { zones });
	for (const answer of [await kit.call(kite.readImpact), await kit.turn(false), await kit.turn(true)]) {
		assert.equal(answer.status, 409);
		assert.equal(answer.body.code, "MIGRATION_PENDING");
		assert.match(answer.body.error, /database needs an update first/);
	}
	assert.equal((await kit.call(kite.patchDomain, { method: "PATCH", body: { dnsSkipped: false } })).status, 200);
	assert.deepEqual(await kite.listSwitchedOffDomains(kit.db), []);
	await kit.send();
	assert.equal(await kite.sendSystemEmail(kit.env, { to: "a@outside.test", subject: "s", text: "t" }), true);
	assert.equal(kit.sent.length, 2);
	assert.equal((await kite.resolveInboundAddress(kit.db, "hello@example.com")).action, "store");
	const { mailboxes } = (await kit.call(kite.listMailboxes)).body;
	assert.deepEqual(mailboxes.find(({ id }) => id === "hello").senderAddresses, [
		"hello@example.com",
		"hello@example.net",
	]);
	await kite.ensureMailboxDomainRouting(kit.env, kit.db, {
		id: "hello",
		domainId: "com",
		localPart: "hello",
		useAllDomains: true,
	});
});

test("any other failure of the lookup stops the send instead of passing for on", async (t) => {
	const kit = await install(t);
	kit.database.db.exec("ALTER TABLE domains RENAME TO domains_gone");
	await assert.rejects(kite.listSwitchedOffDomains(kit.db), /domains/);
});

const encode = (document) => new TextEncoder().encode(JSON.stringify(document)).buffer;

test("a backup keeps the switch, an older one leaves every domain on, and a newer one fits an older schema", async (t) => {
	const source = await install(t);
	fakeCloudflareZones(t);
	source.database.db.exec("UPDATE domains SET disabled_at = 1000 WHERE id = 'com'");
	const newer = JSON.parse(new TextDecoder().decode(await kite.exportDatabaseRecords(source.database)));
	const older = await install(t, { migrations: beforeSwitch });
	const old = JSON.parse(new TextDecoder().decode(await kite.exportDatabaseRecords(older.database)));
	const states = (kit, column) => kit.database.db.prepare(`SELECT id, ${column} FROM domains ORDER BY id`).all();

	const target = await install(t);
	await kite.restoreDatabaseRecords(target.database, encode(newer));
	assert.deepEqual(states(target, "disabled_at"), [
		{ id: "com", disabled_at: 1000 },
		{ id: "net", disabled_at: null },
	]);
	await kite.restoreDatabaseRecords(target.database, encode(old));
	assert.deepEqual(states(target, "disabled_at"), [
		{ id: "com", disabled_at: null },
		{ id: "net", disabled_at: null },
	]);
	await kite.restoreDatabaseRecords(older.database, encode(newer));
	assert.deepEqual(states(older, "hostname"), [
		{ id: "com", hostname: "example.com" },
		{ id: "net", hostname: "example.net" },
	]);
});
