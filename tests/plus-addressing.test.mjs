import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

// Plus-addressing (upstream Mailflare #416): mail to name+tag@ is delivered to name@'s mailbox, the stored message
// records the tagged recipient in a Delivered-To field, and no new mailbox, alias or account name may hold a +.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = makeBundleDirectory("kite-plus-addressing-");
after(() => rmSync(outDir, { recursive: true, force: true }));

/** Automatic reading is not under test here; the real scheduler would pull in the whole agent. */
const stubAgentSchedule = {
	name: "stub-agent-schedule",
	setup(builder) {
		builder.onResolve({ filter: /^@\/lib\/agent\/auto-read\/schedule$/ }, (args) => ({
			path: args.path,
			namespace: "stub",
		}));
		builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
			contents: "export async function scheduleAgentWork() {}",
			loader: "js",
		}));
	},
};

await build({
	entryPoints: {
		utils: join(root, "src/lib/email/delivered-to-utils.ts"),
		validators: join(root, "src/lib/validators.ts"),
		inbound: join(root, "src/lib/email/inbound.ts"),
		intake: join(root, "src/lib/email/intake.ts"),
		runtime: join(root, "server/runtime/sqlite-database.ts"),
		migrate: join(root, "server/runtime/migrate.ts"),
		bucket: join(root, "server/runtime/file-bucket.ts"),
		session: join(root, "src/lib/auth/session.ts"),
		register: join(root, "src/app/api/auth/register/route.ts"),
		accounts: join(root, "src/app/api/accounts/route.ts"),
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
const { withDeliveredTo } = await load("utils");
const validators = await load("validators");
const { processInboundMessage } = await load("inbound");
const { intakeIncomingMail } = await load("intake");
const { SqliteDatabase } = await load("runtime");
const { applyMigrations } = await load("migrate");
const { FileBucket } = await load("bucket");
const { createSession } = await load("session");
const { POST: register } = await load("register");
const { POST: createAccount } = await load("accounts");

// The Worker entrypoint itself, for its email handler; the app's request handler is not part of it.
const workerDir = makeBundleDirectory("kite-plus-addressing-worker-");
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
for (const level of ["info", "warn", "error"]) console[level] = () => {};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const text = (buffer) => decoder.decode(new Uint8Array(buffer));
const message = (to = "list@partner.test", subject = "Receipt") =>
	`From: Shop <orders@partner.test>\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@partner.test>\r\n\r\nThanks\r\n`;

async function setup(t) {
	const database = new SqliteDatabase(":memory:");
	const directory = mkdtempSync(join(tmpdir(), "kite-plus-addressing-bucket-"));
	t.after(() => {
		database.db.close();
		rmSync(directory, { recursive: true, force: true });
	});
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, created_at) VALUES ('owner', 'owner@example.com', 'hash', 'Owner', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('domain-1', 'owner', 'example.com', 'zone-1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mailbox-a', 'owner', 'domain-1', 'name', 1);
	`);
	const bucket = new FileBucket(directory);
	const sent = [];
	const env = { DB: database, BUCKET: bucket, INBOUND_QUEUE: { send: async (body) => sent.push(body) } };
	globalThis.__kiteNodeEnv = env;
	t.after(() => delete globalThis.__kiteNodeEnv);
	const rows = () => database.db.prepare("SELECT mailbox_id, to_addr, raw_r2_key FROM messages").all();
	const stored = async (key) => text(await (await bucket.get(key)).arrayBuffer());
	return { env, sent, rows, stored };
}

test("a tagged recipient is recorded in a Delivered-To field that matches the message's line endings", () => {
	const crlf = encoder.encode(message()).buffer;
	assert.equal(
		text(withDeliveredTo(crlf, "name+news@example.com")),
		`Delivered-To: name+news@example.com\r\n${message()}`,
	);
	const lf = encoder.encode("From: a@partner.test\nSubject: Hi\n\nBody\n").buffer;
	assert.equal(
		text(withDeliveredTo(lf, "name+news@example.com")),
		"Delivered-To: name+news@example.com\nFrom: a@partner.test\nSubject: Hi\n\nBody\n",
	);
	// An untagged recipient, or one that could break the header, leaves the message as it came.
	assert.equal(withDeliveredTo(crlf, "name@example.com"), crlf);
	assert.equal(withDeliveredTo(crlf, "name+x\r\nBcc: someone@else.test@example.com"), crlf);
	assert.equal(withDeliveredTo(crlf, "name+x y@example.com"), crlf);
	assert.equal(withDeliveredTo(crlf, "<name+x@example.com>"), crlf);
	assert.equal(withDeliveredTo(crlf, "name@exa+mple.com"), crlf, "only the local part counts");
	assert.equal(withDeliveredTo(crlf, "name+news"), crlf, "not an address");
	// A message with no line break at all still gets a well-formed field.
	assert.equal(text(withDeliveredTo(encoder.encode("x").buffer, "+@example.com")), "Delivered-To: +@example.com\r\nx");
});

test("intake delivers name+tag@ to name@'s mailbox and the stored copy names the tagged address", async (t) => {
	const { env, sent, rows, stored } = await setup(t);
	const raw = encoder.encode(message("list@partner.test", "intake")).buffer;
	const result = await intakeIncomingMail(
		env,
		{ from: "orders@partner.test", to: "Name+Receipts@example.com", raw, headers: {} },
		{},
	);
	assert.equal(result.action, "store");
	assert.equal(sent.length, 1);
	assert.equal(sent[0].to, "Name+Receipts@example.com", "the queue keeps the envelope recipient");
	await processInboundMessage(env, sent[0]);
	const [row] = rows();
	assert.equal(row.mailbox_id, "mailbox-a");
	assert.equal(row.to_addr, "list@partner.test", "the To field is kept as written");
	assert.ok((await stored(row.raw_r2_key)).startsWith("Delivered-To: Name+Receipts@example.com\r\nFrom: Shop"));
});

test("the Worker's email handler records the tagged recipient too, and leaves untagged mail as it came", async (t) => {
	const { env, sent, rows, stored } = await setup(t);
	const live = (to, body) => ({
		from: "orders@partner.test",
		to,
		rawSize: body.length,
		raw: new Response(body).body,
		headers: new Headers({ subject: "Receipt" }),
		setReject: (reason) => assert.fail(`rejected: ${reason}`),
		forward: async () => assert.fail("nothing forwards here"),
	});
	await worker.email(live("name+shop@example.com", message("name+shop@example.com", "tagged")), env, {});
	await worker.email(live("name@example.com", message("name@example.com", "plain")), env, {});
	assert.equal(sent.length, 2);
	for (const payload of sent) await processInboundMessage(env, payload);
	const [tagged, plain] = rows();
	assert.equal(tagged.mailbox_id, "mailbox-a");
	assert.equal(tagged.to_addr, "name+shop@example.com");
	assert.ok((await stored(tagged.raw_r2_key)).startsWith("Delivered-To: name+shop@example.com\r\n"));
	assert.equal(plain.mailbox_id, "mailbox-a");
	assert.equal(await stored(plain.raw_r2_key), message("name@example.com", "plain"));
});

test("no new mailbox, alias or account name may hold a +, and the answer says why", () => {
	const { PLUS_TAG_MESSAGE, refusedPlusTag } = validators;
	const cases = [
		[validators.mailboxSchema, { domainId: "d", localPart: "sales+eu" }, "localPart"],
		[validators.createMailboxAliasSchema, { domainId: "d", localPart: "sales+eu" }, "localPart"],
		[validators.accountMailboxSchema, { domainId: "d", localPart: "sales+eu" }, "localPart"],
		[validators.createAccountSchema, { domainId: "d", username: "ann+x", password: "long-enough-1" }, "username"],
		[validators.createUserAccountSchema, { domainId: "d", username: "ann+x", password: "long-enough-1" }, "username"],
		[
			validators.firstRunRegisterSchema,
			{ domain: "example.com", username: "ann+x", password: "long-enough-1", resetEmail: "ann@partner.test" },
			"username",
		],
		[
			validators.primaryDomainRegisterSchema,
			{ username: "ann+x", password: "long-enough-1", resetEmail: "ann@partner.test" },
			"username",
		],
	];
	for (const [schema, input, field] of cases) {
		const refused = schema.safeParse(input);
		assert.equal(refused.success, false, `${field}: ${JSON.stringify(input)}`);
		assert.equal(refusedPlusTag(refused.error), true);
		assert.ok(refused.error.issues.some((issue) => issue.message === PLUS_TAG_MESSAGE));
		const plain = schema.safeParse({ ...input, [field]: input[field].replace("+", "-") });
		assert.equal(plain.success, true, JSON.stringify(plain.error?.issues));
	}
	// Any other refusal is not mistaken for a +.
	const spaced = validators.createMailboxAliasSchema.safeParse({ domainId: "d", localPart: "sales eu" });
	assert.equal(spaced.success, false);
	assert.equal(refusedPlusTag(spaced.error), false);
});

test("the setup page and Admin → Accounts answer the reason for ann+x, not a generic refusal", async (t) => {
	await setup(t);
	const post = (url, body, headers = {}) =>
		new Request(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });
	const firstRun = await register(
		post(
			"https://kite.test/api/auth/register",
			JSON.stringify({ domain: "new.test", username: "ann+x", password: "long-enough-1", resetEmail: "a@b.test" }),
		),
	);
	assert.equal(firstRun.status, 400);
	assert.equal((await firstRun.json()).error, validators.PLUS_TAG_MESSAGE);

	globalThis.__kiteNodeEnv.DB.db.exec("UPDATE users SET role = 'admin', is_primary_admin = 1 WHERE id = 'owner'");
	const session = await createSession(globalThis.__kiteNodeEnv, "owner");
	const account = { domainId: "domain-1", username: "ann+x", password: "long-enough-1" };
	const created = await createAccount(
		post("https://kite.test/api/accounts", JSON.stringify(account), { Authorization: `Bearer ${session}` }),
	);
	assert.equal(created.status, 400);
	assert.equal((await created.json()).error, validators.PLUS_TAG_MESSAGE);
	// Any other refusal keeps the field details.
	const short = await createAccount(
		post("https://kite.test/api/accounts", JSON.stringify({ ...account, username: "" }), {
			Authorization: `Bearer ${session}`,
		}),
	);
	assert.equal(short.status, 400);
	assert.equal(typeof (await short.json()).error, "object");
});
