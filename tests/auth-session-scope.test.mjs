import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { copyMigrationsBefore, migrationsDir } from "./support/module-database.mjs";
import { root } from "./support/modules-bundle.mjs";

// Authentication and mailbox scope run in front of almost every route, so each is one query (or one wave of
// queries) instead of a chain. These tests pin who is let in and what they see: a revoked or expired session, a
// disabled account, and shared mailboxes behave exactly as they did with the separate queries.

const bundleDirectory = makeBundleDirectory("kite-auth-session-scope-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { createDb } from "./src/db/index.ts";
			export {
				createSession,
				deleteSession,
				deleteUserSessions,
				getUserFromSession,
				setPasswordAndEndAccess,
			} from "./src/lib/auth/session.ts";
			export { getCurrentUser } from "./src/lib/auth/cookies.ts";
			export {
				getMailboxAccessLevel,
				listAccessibleMailboxes,
				listAccessibleMailboxIds,
			} from "./src/lib/mailboxes/access.ts";
		`,
		resolveDir: root,
		sourcefile: "auth-session-scope-entry.ts",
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
	alias: {
		"next/headers": "next/headers.js",
		"cloudflare:workers": "./server/runtime/cloudflare-workers.ts",
	},
	logLevel: "silent",
});
const kite = await import(pathToFileURL(join(bundleDirectory, "entry.mjs")).href);

const scratch = makeBundleDirectory("kite-auth-session-scope-dirs-");
after(() => rmSync(scratch, { recursive: true, force: true }));

async function harness(t, { migrations = migrationsDir } = {}) {
	const directory = mkdtempSync(join(tmpdir(), "kite-auth-session-scope-"));
	const database = new kite.SqliteDatabase(join(directory, "kite.sqlite"));
	t.after(() => {
		database.db.close();
		rmSync(directory, { recursive: true, force: true });
	});
	await kite.applyMigrations(database, migrations);
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES
			('owner', 'owner@example.com', 'hash', 'Owner', 'admin', 1),
			('member', 'member@example.com', 'hash', 'Member', 'user', 1),
			('outsider', 'outsider@example.com', 'hash', 'Outsider', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES
			('domain-1', 'owner', 'example.com', 'zone-1', 'active', 1);
	`);
	const env = { DB: database };
	return { database, env, db: kite.createDb(database) };
}

function seedMailboxes(database) {
	database.db.exec(`
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, disabled, created_at) VALUES
			('owner-personal', 'owner', 'domain-1', 'owner', 'personal', 0, 1),
			('team', 'owner', 'domain-1', 'team', 'shared', 0, 2),
			('sales', 'owner', 'domain-1', 'sales', 'shared', 0, 3),
			('archive', 'owner', 'domain-1', 'archive', 'shared', 1, 4),
			('legacy', 'owner', 'domain-1', 'legacy', 'personal', 0, 5),
			('member-personal', 'member', 'domain-1', 'member', 'personal', 0, 6);
		INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES
			('access-team', 'team', 'member', 'read_only', 1),
			('access-sales', 'sales', 'member', 'send_as', 1),
			('access-archive', 'archive', 'member', 'full_access', 1),
			('access-legacy', 'legacy', 'member', 'full_access', 1);
	`);
}

const bearer = (token) =>
	new Request("http://kite.local/api/auth/me", { headers: { Authorization: `Bearer ${token}` } });

test("a live session resolves to its own user, whole row, in one query", async (t) => {
	const { env } = await harness(t);
	const ownerToken = await kite.createSession(env, "owner");
	const memberToken = await kite.createSession(env, "member");
	const owner = await kite.getUserFromSession(env, ownerToken);
	assert.equal(owner?.id, "owner");
	assert.equal(owner.email, "owner@example.com");
	assert.equal(owner.role, "admin");
	assert.equal(owner.passwordHash, "hash");
	assert.equal((await kite.getUserFromSession(env, memberToken))?.id, "member");
	assert.equal(await kite.getUserFromSession(env, undefined), null);
	assert.equal(await kite.getUserFromSession(env, "sess_unknown"), null);
});

test("an expired session is refused", async (t) => {
	const { database, env } = await harness(t);
	const token = await kite.createSession(env, "member");
	database.db.exec(`UPDATE sessions SET expires_at = ${Math.floor(Date.now() / 1000) - 1}`);
	assert.equal(await kite.getUserFromSession(env, token), null);
	assert.equal(await kite.getCurrentUser(env, bearer(token)), null);
});

test("a signed-out or revoked session is refused at once", async (t) => {
	const { env } = await harness(t);
	const first = await kite.createSession(env, "member");
	const second = await kite.createSession(env, "member");
	const third = await kite.createSession(env, "member");
	const other = await kite.createSession(env, "owner");

	await kite.deleteSession(env, first);
	assert.equal(await kite.getUserFromSession(env, first), null);
	assert.equal((await kite.getUserFromSession(env, second))?.id, "member");

	// Signed out everywhere except the session that asked; another user's session is untouched.
	await kite.deleteUserSessions(env, "member", third);
	assert.equal(await kite.getUserFromSession(env, second), null);
	assert.equal((await kite.getUserFromSession(env, third))?.id, "member");
	assert.equal((await kite.getUserFromSession(env, other))?.id, "owner");

	// A new password (here set by an admin, with no session kept) ends every remaining one.
	await kite.setPasswordAndEndAccess(env, "member", "new-hash");
	assert.equal(await kite.getUserFromSession(env, third), null);
	assert.equal((await kite.getUserFromSession(env, other))?.id, "owner");
});

test("a session of a deleted or disabled account lets nobody in", async (t) => {
	const { database, env } = await harness(t);
	const member = await kite.createSession(env, "member");
	database.db.exec("UPDATE users SET disabled = 1 WHERE id = 'member'");
	assert.equal(await kite.getCurrentUser(env, bearer(member)), null);
	database.db.exec("UPDATE users SET disabled = 0 WHERE id = 'member'");
	assert.equal((await kite.getCurrentUser(env, bearer(member)))?.id, "member");

	const outsider = await kite.createSession(env, "outsider");
	database.db.exec("PRAGMA foreign_keys = OFF; DELETE FROM users WHERE id = 'outsider'; PRAGMA foreign_keys = ON;");
	assert.equal(await kite.getUserFromSession(env, outsider), null);
});

test("sign-in keeps working while a users column is still to be added by a pending migration", async (t) => {
	const { env } = await harness(t, { migrations: copyMigrationsBefore(scratch, 58) });
	const token = await kite.createSession(env, "member");
	const user = await kite.getUserFromSession(env, token);
	assert.equal(user?.id, "member");
	// `agent_max_steps` (migration 0058) reads as its schema default.
	assert.equal(user.agentMaxSteps, 15);
});

test("listAccessibleMailboxes returns owned mailboxes and the shared mailboxes shared with the user, nothing else", async (t) => {
	const { database, db } = await harness(t);
	seedMailboxes(database);
	const owner = { id: "owner", email: "owner@example.com", role: "admin" };
	const member = { id: "member", email: "member@example.com", role: "user" };
	const outsider = { id: "outsider", email: "outsider@example.com", role: "user" };

	const owned = await kite.listAccessibleMailboxes(db, owner);
	assert.deepEqual(owned.map((row) => row.id).sort(), ["legacy", "owner-personal", "sales", "team"]);
	assert.ok(owned.every((row) => row.permission === "full_access" && row.hostname === "example.com"));
	assert.deepEqual(
		owned.filter((row) => row.isPrimary).map((row) => row.id),
		["owner-personal"],
	);

	const shared = await kite.listAccessibleMailboxes(db, member);
	// Owned first, then shared; a disabled mailbox and a share on a personal mailbox give nothing.
	assert.deepEqual([shared[0].id, shared[0].permission, shared[0].isPrimary], ["member-personal", "full_access", true]);
	assert.deepEqual(
		shared
			.slice(1)
			.map((row) => `${row.id}:${row.permission}`)
			.sort(),
		["sales:send_as", "team:read_only"],
	);
	assert.equal("avatarKey" in shared[0], false);
	assert.equal(shared[0].hasAvatar, false);

	assert.deepEqual(await kite.listAccessibleMailboxes(db, outsider), []);
	assert.deepEqual((await kite.listAccessibleMailboxIds(db, member)).sort(), ["member-personal", "sales", "team"]);
});

test("getMailboxAccessLevel gives owners full access and members exactly their share", async (t) => {
	const { database, db } = await harness(t);
	seedMailboxes(database);
	const owner = { id: "owner", role: "admin" };
	const member = { id: "member", role: "user" };
	const outsider = { id: "outsider", role: "user" };

	const own = await kite.getMailboxAccessLevel(db, owner, "team");
	assert.equal(own?.isOwner, true);
	assert.equal(own.permission, "full_access");
	assert.equal(own.canManage, true);
	assert.equal(own.mailbox.id, "team");
	assert.equal(own.mailbox.localPart, "team");

	const readOnly = await kite.getMailboxAccessLevel(db, member, "team");
	assert.deepEqual(
		{ ...readOnly, mailbox: readOnly.mailbox.id },
		{
			mailbox: "team",
			permission: "read_only",
			isOwner: false,
			canRead: true,
			canSendAs: false,
			canSendOnBehalf: false,
			canManage: false,
		},
	);
	const sendAs = await kite.getMailboxAccessLevel(db, member, "sales");
	assert.equal(sendAs?.permission, "send_as");
	assert.equal(sendAs.canSendAs, true);
	assert.equal(sendAs.canManage, false);

	// No share, a share on a personal mailbox, a disabled mailbox and an unknown id all answer null.
	assert.equal(await kite.getMailboxAccessLevel(db, outsider, "team"), null);
	assert.equal(await kite.getMailboxAccessLevel(db, member, "legacy"), null);
	assert.equal(await kite.getMailboxAccessLevel(db, member, "owner-personal"), null);
	assert.equal(await kite.getMailboxAccessLevel(db, member, "archive"), null);
	assert.equal(await kite.getMailboxAccessLevel(db, owner, "archive"), null);
	assert.equal(await kite.getMailboxAccessLevel(db, owner, "missing"), null);

	// Another member's share does not leak into this one's answer, and a revoked share answers null at once.
	database.db.exec(
		"INSERT INTO mailbox_access (id, mailbox_id, user_id, permission, created_at) VALUES ('access-outsider', 'team', 'outsider', 'full_access', 1)",
	);
	assert.equal((await kite.getMailboxAccessLevel(db, member, "team"))?.permission, "read_only");
	assert.equal((await kite.getMailboxAccessLevel(db, outsider, "team"))?.permission, "full_access");
	database.db.exec("DELETE FROM mailbox_access WHERE id = 'access-team'");
	assert.equal(await kite.getMailboxAccessLevel(db, member, "team"), null);
	assert.deepEqual((await kite.listAccessibleMailboxIds(db, member)).sort(), ["member-personal", "sales"]);
});
