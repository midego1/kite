import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { lib, MINUTE, outageFixture, rawKey, START } from "./support/backup-outage.mjs";

// A full backup finds mail files through the database, its manifest is read back through a check of their keys, and
// a restore writes only keys that pass it. A kind of key that one of them does not know is mail somebody loses, so
// every place that writes a file to storage is listed here with the kinds of mail key it writes.

/** Every file that writes to a bucket: how often, and which kinds of mail key (`KINDS`), if any. */
const WRITERS = {
	"src/app/api/drafts/[id]/attachments/[attachmentId]/route.ts": [1, "bodies"],
	"src/lib/avatar-images.ts": [2],
	"src/lib/alerts/relay-signature.ts": [1],
	"src/lib/alerts/state.ts": [1],
	"src/lib/backups/backup-writer.ts": [1],
	"src/lib/backups/objects-store.ts": [1],
	"src/lib/backups/restore-job-store.ts": [1],
	"src/lib/branding/service.ts": [1],
	"src/lib/contacts/gravatar.ts": [2],
	"src/lib/drive/attachments.ts": [1],
	"src/lib/drive/receipts.ts": [2],
	"src/lib/drive/uploads.ts": [1],
	"src/lib/email/attachment-repair.ts": [1, "attachments"],
	"src/lib/email/attachment-storage-batches.ts": [2, "attachments"],
	"src/lib/email/attachment-storage.ts": [1, "attachments"],
	"src/lib/email/bodies.ts": [1, "bodies"],
	"src/lib/email/held-notices.ts": [1],
	"src/lib/email/inbound.ts": [1, "inbound"],
	"src/lib/email/intake.ts": [1, "inbound"],
	"src/lib/email/raw-sweeper.ts": [1],
	"src/lib/external-accounts/submit.ts": [1, "sent"],
	"src/lib/external-accounts/sync-run.ts": [1, "external"],
	"src/lib/import/service.ts": [1, "imports"],
	"src/lib/jmap/blobs.ts": [2, "jmap-uploads", "drafts"],
	"src/lib/storage/auto-setup.ts": [1],
	"src/lib/storage/health.ts": [1],
	// These two pass on whatever key they are given.
	"src/lib/storage/migration.ts": [1],
	"src/lib/storage/router.ts": [2],
};
/** Files whose `.put(` is no object storage: the browser's own database, a hub's state, a linked folder. */
const OTHER_PUTS = new Set([
	"src/lib/drive/mount-files.ts",
	"src/lib/local-copy/local-copy.ts",
	"src/lib/realtime/hub.ts",
]);

/** A key of each kind, made by the code that writes it, and the database column that names it. */
const KINDS = {
	inbound: { key: () => lib.newInboundRawKey(), named: "raw" },
	imports: { key: () => "imports/msg_1.eml", named: "raw" },
	drafts: { key: () => lib.rawDraftKey("msg_1"), named: "raw" },
	sent: { key: () => lib.sentRawKey("msg_1"), named: "raw" },
	external: { key: () => lib.externalRawKey("xac_1", 7, 12, "junk"), named: "raw" },
	attachments: { key: () => lib.attachmentObjectKey("msg-03", "att_1"), named: "attachment" },
	bodies: { key: () => lib.htmlBodyObjectKey("msg-03"), named: "body" },
};
/** What a client uploads for a draft it has yet to make: no mail names it, and the draft gets its own file. */
const TEMPORARY = ["jmap-uploads"];

function sources(directory) {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const file = path.join(directory, entry.name);
		if (entry.isDirectory()) return sources(file);
		return /\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [file] : [];
	});
}

test("every place that writes a file to storage is known here, with the kinds of mail key it writes", () => {
	const found = {};
	for (const file of [...sources("src"), ...sources("server"), "worker.ts", "worker-utils.ts"]) {
		const puts = readFileSync(file, "utf8").match(/\.put\(/g)?.length;
		if (puts && !OTHER_PUTS.has(file)) found[file] = puts;
	}
	assert.deepEqual(
		found,
		Object.fromEntries(Object.entries(WRITERS).map(([file, [puts]]) => [file, puts])),
		"a new write to storage: list it, and when it writes a new kind of mail key, make the backup take it (KINDS)",
	);
	const written = new Set(Object.values(WRITERS).flatMap(([, ...kinds]) => kinds));
	assert.deepEqual([...written].sort(), [...Object.keys(KINDS), ...TEMPORARY].sort());
});

test("the kinds of mail key are the ones the storage router knows as mail, and synced mail", () => {
	const source = readFileSync("src/lib/storage/object-classes-utils.ts", "utf8");
	const [, list] = /\["mail", \[([^\]]*)\]\]/.exec(source);
	const routed = [...list.matchAll(/"([^"]+)\/"/g)].map(([, prefix]) => prefix);
	assert.deepEqual([...routed, "external"].sort(), [...Object.keys(KINDS), ...TEMPORARY].sort());
	for (const [kind, { key }] of Object.entries(KINDS)) {
		assert.ok(key().startsWith(`${kind}/`), kind);
		assert.equal(lib.objectClassOf(key()), kind === "external" ? "system" : "mail");
	}
});

test("a backup takes every kind of mail file, keeps it in its list, and a restore brings it back", async (t) => {
	const { env, db, failing, row, listed, backUp, work } = await outageFixture(t);
	const keys = Object.entries(KINDS).map(([kind, { key, named }]) => ({ kind, key: key(), named }));
	for (const [index, { kind, key, named }] of keys.entries()) {
		await env.BUCKET.put(key, `file of ${kind}`);
		if (named === "raw")
			db.db.prepare("UPDATE messages SET raw_r2_key = ? WHERE id = ?").run(key, `msg-${String(10 + index)}`);
		else if (named === "body")
			db.db.prepare("UPDATE messages SET html_body_key = ?, body_size = 10 WHERE id = 'msg-03'").run(key);
		else
			db.db
				.prepare(
					"INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, created_at) VALUES ('att_1', 'msg-03', 'a.txt', 'text/plain', 4, ?, 1)",
				)
				.run(key);
	}
	// Every file fails at first, so each part is read back and written again.
	failing.mail = () => Date.now() < START + MINUTE;
	const id = await backUp();
	assert.deepEqual([row(id).objects_failed, row(id).objects_missing], [0, 0]);
	assert.equal((await listed(id)).completeness, "complete");
	for (const { key } of keys) await env.BUCKET.delete(key);
	await env.BUCKET.delete(rawKey(40));
	assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
	await work();
	const result = JSON.parse(row(id).objects_restore);
	assert.deepEqual([result.restored, result.failed], [keys.length + 1, 0]);
	for (const { kind, key } of keys) assert.equal(await (await env.BUCKET.get(key)).text(), `file of ${kind}`);
});
