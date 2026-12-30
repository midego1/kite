import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { openSqlite } from "./support/backup-databases.mjs";
import { DAY, HOUR, lib, MINUTE } from "./support/backup-outage.mjs";
import { fixture, LIMIT, RESTORE_JOB, restoreHalfway } from "./support/backup-server.mjs";

/**
 * Uploads in parts that nobody ends stay in `.multipart` on a self-hosted server. The maintenance clears the old ones,
 * and nothing that is still written, that Drive goes on with, or that is not such an upload. The same for the files that
 * are written beside their target until they are whole.
 */
const scratch = mkdtempSync(join(tmpdir(), "kite-unfinished-uploads-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** A server whose file bucket runs on `clock.now`, a clock nobody can set; `restart()` is a new process. */
async function server(t) {
	const kite = await fixture(t, openSqlite, { mails: 1 });
	const root = mkdtempSync(join(scratch, "blobs-"));
	const clock = { now: 0 };
	const folder = join(root, ".multipart");
	const open = () => new lib.FileBucket(root, () => clock.now);
	const env = { ...kite.env, DB: kite.DB, BUCKET: open() };
	const age = (path, ms) => {
		const at = new Date(Date.now() - ms);
		utimesSync(path, at, at);
	};
	/** An upload of one part, last written `ms` ago. A process that is gone now made it, unless `bucket` is given. */
	const upload = async (key, ms, bucket = open()) => {
		const made = await bucket.createMultipartUpload(key);
		const part = await made.uploadPart(1, "a part");
		setAge(made.uploadId, ms);
		return { ...made, part, path: join(folder, made.uploadId) };
	};
	const setAge = (uploadId, ms) => {
		const path = join(folder, uploadId);
		for (const name of readdirSync(path)) age(join(path, name), ms);
		age(path, ms);
	};
	const clear = () => lib.clearUnfinishedUploads(env, new Date());
	/** Both clocks go on. */
	const wait = (ms) => {
		clock.now += ms;
		kite.wait(ms);
	};
	/** What two looks an hour apart clear. */
	const clearTwice = async () => {
		assert.equal(await clear(), 0, "one look is never enough");
		wait(HOUR);
		return clear();
	};
	const left = () => readdirSync(folder).sort();
	return { kite, root, folder, clock, env, open, age, setAge, upload, clear, clearTwice, wait, left };
}

/** For what the maintenance starts and does not wait for: answers what the next call of `object[name]` answers. */
function nextOf(kite, object, name) {
	const calls = [];
	const call = object[name].bind(object);
	object[name] = (...args) => {
		calls.push(call(...args));
		return calls.at(-1);
	};
	let taken = 0;
	return async () => {
		await kite.until(() => calls.length > taken);
		return calls[taken++];
	};
}

test("an export that was cut off is cleared after a week, and a younger one stays", LIMIT, async (t) => {
	const { upload, clearTwice, left } = await server(t);
	await upload("backups/2026-09-20-old.json", 8 * DAY);
	const young = await upload("backups/2026-09-26-young.json", 6 * DAY);
	assert.equal(await clearTwice(), 1);
	assert.deepEqual(left(), [young.uploadId]);
});

test("the maintenance of the server clears it", LIMIT, async (t) => {
	const { kite, folder, open, setAge } = await server(t);
	const root = join(folder, "..");
	const cutOff = await open().createMultipartUpload("backups/cut-off.json");
	await cutOff.uploadPart(1, "a part");
	setAge(cutOff.uploadId, 8 * DAY);
	// The real clock of the process, an hour ahead at each look.
	let ahead = 0;
	const real = performance.now.bind(performance);
	t.mock.method(performance, "now", () => real() + ahead);
	const env = { ...kite.env, DB: kite.DB, BUCKET: new lib.FileBucket(root) };
	let tick;
	t.mock.method(globalThis, "setInterval", (run) => ((tick = run), 0));
	lib.startScheduler(env)();
	const look = nextOf(kite, env.BUCKET.unfinished, "abandoned");
	kite.wait(HOUR);
	tick();
	assert.deepEqual(await look(), []);
	assert.deepEqual(readdirSync(folder), [cutOff.uploadId]);
	ahead = HOUR;
	kite.wait(HOUR);
	tick();
	assert.deepEqual(await look(), [cutOff.uploadId]);
	await kite.until(() => !existsSync(join(folder, cutOff.uploadId)));
	assert.deepEqual(readdirSync(folder), []);
});

test("an export this process still writes is left alone, whatever the clock says", LIMIT, async (t) => {
	const { env, upload, wait, clear, clearTwice, left, setAge, kite } = await server(t);
	const running = await upload("backups/running.json", 0, env.BUCKET);
	// The clock jumps a month, and the disk says the same.
	kite.wait(30 * DAY);
	assert.equal(await clearTwice(), 0);
	assert.deepEqual(left(), [running.uploadId]);
	// It goes on after days without a part, and can be completed.
	wait(5 * DAY);
	const second = await running.uploadPart(2, " and another");
	setAge(running.uploadId, 9 * DAY);
	wait(6 * DAY);
	assert.equal(await clear(), 0);
	await running.complete([running.part, second]);
	assert.equal(await (await env.BUCKET.get("backups/running.json")).text(), "a part and another");
	assert.deepEqual(left(), []);
});

test("another process on the same folder that writes is left alone when the clock jumps", LIMIT, async (t) => {
	const { upload, open, wait, clear, kite, left, clock } = await server(t);
	const other = await upload("backups/other.json", 0, open());
	kite.wait(30 * DAY);
	assert.equal(await clear(), 0);
	for (let part = 2; part < 5; part++) {
		wait(50 * MINUTE);
		await other.uploadPart(part, "more");
		// The disk has the real time, a month behind.
		assert.equal(await clear(), 0, `part ${part}`);
	}
	assert.deepEqual(left(), [other.uploadId]);
	// Looks right after each other prove nothing, however far the clock was put.
	kite.wait(30 * DAY);
	clock.now += MINUTE;
	assert.equal(await clear(), 0);
});

test("a clock that was put back clears nothing", LIMIT, async (t) => {
	const { upload, clearTwice, left } = await server(t);
	const upload1 = await upload("backups/future.json", -20 * DAY);
	assert.equal(await clearTwice(), 0);
	assert.deepEqual(left(), [upload1.uploadId]);
});

test("a server that was off for a week clears at its second look, not at its start", LIMIT, async (t) => {
	const { upload, clear, wait, left } = await server(t);
	await upload("backups/before.json", 20 * DAY);
	assert.equal(await clear(), 0);
	wait(59 * MINUTE);
	assert.equal(await clear(), 0);
	wait(MINUTE);
	assert.equal(await clear(), 1);
	assert.deepEqual(left(), []);
});

test("an upload that Drive still names is left to Drive", LIMIT, async (t) => {
	const { upload, clearTwice, left, kite } = await server(t);
	const named = await upload("drive/item-1", 9 * DAY);
	await upload("drive/item-2", 9 * DAY);
	await kite.run(
		"INSERT INTO drive_items (id, owner_id, kind, name, status, upload_id, created_at, updated_at) VALUES ('item-1', 'owner', 'file', 'a.txt', 'uploading', ?, 1, 1)",
		named.uploadId,
	);
	assert.equal(await clearTwice(), 1);
	assert.deepEqual(left(), [named.uploadId]);
});

test("nothing is cleared during a restore, after half of one, nor for a week after", LIMIT, async (t) => {
	const { upload, env, clear, clearTwice, wait, left, kite } = await server(t);
	const id = await kite.backUp();
	await upload("backups/cut-off.json", 9 * DAY);
	await restoreHalfway(kite, id);
	const { job } = await lib.readRestoreJob(kite.env.BUCKET);
	const say = (patch) => env.BUCKET.put(RESTORE_JOB, JSON.stringify({ ...job, ...patch }));
	await say({});
	assert.equal(await clearTwice(), 0);
	await say({ status: "failed", needsRecovery: true, finishedAt: new Date(Date.now() - 30 * DAY).toISOString() });
	wait(HOUR);
	assert.equal(await clear(), 0);
	await say({ status: "completed", needsRecovery: false, finishedAt: new Date().toISOString() });
	wait(6 * DAY);
	assert.equal(await clear(), 0);
	assert.equal(left().length, 1);
	wait(DAY + MINUTE);
	assert.equal(await clear(), 1);
	assert.deepEqual(left(), []);
});

test("only uploads of its own are touched: no link, no strange name, nothing outside", LIMIT, async (t) => {
	const { upload, age, setAge, folder, root, clearTwice, left, open } = await server(t);
	await open().put("inbound/mail.eml", "mail");
	age(join(root, "inbound/mail.eml"), 90 * DAY);
	const outside = mkdtempSync(join(scratch, "outside-"));
	writeFileSync(join(outside, "upload.json"), "{}");
	writeFileSync(join(outside, "part-1"), "precious");
	for (const path of [join(outside, "upload.json"), join(outside, "part-1"), outside]) age(path, 90 * DAY);
	const good = await upload("backups/good.json", 9 * DAY);
	// A link in the place of an upload, one in the place of a part, a folder in an upload, a file nobody knows.
	const uuid = (digit) => `${digit.repeat(8)}-0000-4000-8000-000000000000`;
	symlinkSync(outside, join(folder, uuid("a")));
	const linked = await upload("backups/linked.json", 0);
	symlinkSync(join(outside, "part-1"), join(linked.path, "part-2"));
	const nested = await upload("backups/nested.json", 0);
	mkdirSync(join(nested.path, "part-2"));
	const strange = await upload("backups/strange.json", 0);
	writeFileSync(join(strange.path, "notes.txt"), "mine");
	mkdirSync(join(folder, "notes"));
	writeFileSync(join(folder, uuid("b")), "a file");
	for (const name of [linked.uploadId, nested.uploadId, strange.uploadId, "notes"]) setAge(name, 9 * DAY);
	age(join(folder, uuid("b")), 9 * DAY);
	const before = left();
	assert.equal(await clearTwice(), 1);
	assert.deepEqual(
		left(),
		before.filter((name) => name !== good.uploadId),
	);
	assert.equal(readFileSync(join(outside, "part-1"), "utf8"), "precious");
	assert.equal(await (await open().get("inbound/mail.eml")).text(), "mail");
});

test("an upload that cannot be read does not hold up the others", LIMIT, async (t) => {
	const { upload, clear, clearTwice, left, wait } = await server(t);
	const closed = await upload("backups/closed.json", 9 * DAY);
	await upload("backups/open.json", 9 * DAY);
	const { readdir } = fsPromises;
	t.mock.method(fsPromises, "readdir", async (path, ...args) => {
		if (path === closed.path) throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
		return readdir(path, ...args);
	});
	syncBuiltinESMExports();
	t.after(() => (t.mock.restoreAll(), syncBuiltinESMExports()));
	assert.equal(await clearTwice(), 1);
	assert.deepEqual(left(), [closed.uploadId]);
	// It is said once a day, not at every look.
	const warn = t.mock.method(console, "warn", () => {});
	const said = () =>
		warn.mock.calls.filter(({ arguments: [line] }) => String(line).includes("upload_unreadable")).length;
	for (let looks = 0; looks < 24 * 12; looks++) {
		wait(5 * MINUTE);
		await clear();
	}
	assert.equal(said(), 1);
});

test("a folder that is a link itself is left alone", LIMIT, async (t) => {
	const { upload, folder, clearTwice } = await server(t);
	const { uploadId } = await upload("backups/cut-off.json", 9 * DAY);
	const elsewhere = `${folder}-elsewhere`;
	renameSync(folder, elsewhere);
	symlinkSync(elsewhere, folder);
	assert.equal(await clearTwice(), 0);
	assert.deepEqual(readdirSync(elsewhere), [uploadId]);
});

test("an upload that changes between the look and the removal stays", LIMIT, async (t) => {
	const { upload, env, open, folder, wait, clock } = await server(t);
	const cutOff = await upload("backups/cut-off.json", 9 * DAY);
	const { unfinished } = env.BUCKET;
	await unfinished.abandoned(new Date());
	wait(HOUR);
	assert.deepEqual(await unfinished.abandoned(new Date()), [cutOff.uploadId]);
	await open().resumeMultipartUpload("backups/cut-off.json", cutOff.uploadId).uploadPart(2, "more");
	assert.equal(await unfinished.remove(cutOff.uploadId), false);
	assert.equal(clock.now, HOUR);
	assert.ok(existsSync(join(folder, cutOff.uploadId, "part-2")));
});

test("no uploads, no folder: nothing to do", LIMIT, async (t) => {
	const { clear, clearTwice } = await server(t);
	assert.equal(await clear(), 0);
	assert.equal(await clearTwice(), 0);
});

const PARTIAL = /\.[\da-f-]{36}\.partial$/;
const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";

/** The same server, with files that were being written when their process was stopped. */
async function halfWritten(t) {
	const all = await server(t);
	const { env, root, open, age, wait } = all;
	const partials = () =>
		readdirSync(root, { recursive: true })
			.filter((name) => PARTIAL.test(name))
			.sort();
	/** Begins to write `key` and stops halfway, `ms` ago. `goOn` is for a process that is not gone after all. */
	const cutOff = async (key, ms, bucket = open()) => {
		const before = new Set(partials());
		let line;
		const body = new ReadableStream({ start: (it) => ((line = it), it.enqueue(Buffer.from("half "))) });
		const written = bucket.put(key, body);
		written.catch(() => {});
		const path = () => partials().find((name) => !before.has(name));
		await all.kite.until(() => path() && readFileSync(join(root, path()), "utf8") === "half ");
		const file = join(root, path());
		age(file, ms);
		const more = async (text) => {
			const size = readFileSync(file).length;
			line.enqueue(Buffer.from(text));
			await all.kite.until(() => readFileSync(file).length > size);
		};
		return { file, name: path(), more, goOn: async (text) => (line.enqueue(Buffer.from(text)), line.close(), written) };
	};
	const find = () => lib.findHalfWrittenFiles(env, new Date());
	const clear = () => lib.clearHalfWrittenFiles(env, new Date());
	/** What the walk of a night and two looks an hour apart clear. */
	const night = async () => {
		await find();
		assert.equal(await clear(), 0, "one look is never enough");
		wait(HOUR);
		return clear();
	};
	return { ...all, partials, cutOff, find, clear, night };
}

test("a file that was cut off is cleared after a week, a younger one and whole ones stay", LIMIT, async (t) => {
	const { cutOff, night, partials, open, root, age, folder } = await halfWritten(t);
	const bucket = open();
	await bucket.put("inbound/a.eml", "old mail");
	await cutOff("inbound/a.eml", 8 * DAY);
	await cutOff("backups/objects/bak_1/files/inbound/b.eml", 30 * DAY);
	const young = await cutOff("inbound/c.eml", 6 * DAY);
	for (const name of ["inbound/a.eml", "inbound/a.eml.meta.json"]) age(join(root, name), 90 * DAY);
	// In an upload in parts it is for the other clean-up.
	const part = join(folder, UUID, `part-1.${UUID}.partial`);
	mkdirSync(join(folder, UUID), { recursive: true });
	writeFileSync(part, "x");
	age(part, 90 * DAY);
	assert.equal(await night(), 2);
	assert.deepEqual(partials(), [join(".multipart", UUID, `part-1.${UUID}.partial`), young.name]);
	assert.equal(await (await bucket.get("inbound/a.eml")).text(), "old mail");
});

test("completing an upload that was cut off leaves such a file too", LIMIT, async (t) => {
	const { kite, upload, open, night, partials, root, age } = await halfWritten(t);
	const made = await upload("drive/item-1", 0);
	// The process stops between the last byte and the new name.
	const stopped = t.mock.method(fsPromises, "rename", () => new Promise(() => {}));
	syncBuiltinESMExports();
	void open().resumeMultipartUpload("drive/item-1", made.uploadId).complete([made.part]);
	await kite.until(() => stopped.mock.callCount());
	stopped.mock.restore();
	syncBuiltinESMExports();
	const [left] = partials();
	age(join(root, left), 8 * DAY);
	assert.equal(await night(), 1);
	assert.deepEqual(partials(), []);
});

test("the maintenance of the server clears a half written file, and walks once a day", LIMIT, async (t) => {
	const { kite, root, cutOff } = await halfWritten(t);
	const { file } = await cutOff("inbound/a.eml", 8 * DAY);
	let ahead = 0;
	const real = performance.now.bind(performance);
	t.mock.method(performance, "now", () => real() + ahead);
	const { opendir } = fsPromises;
	let walks = 0;
	t.mock.method(fsPromises, "opendir", (path, ...args) => (path === root && walks++, opendir(path, ...args)));
	syncBuiltinESMExports();
	t.after(() => (t.mock.restoreAll(), syncBuiltinESMExports()));
	const env = { ...kite.env, DB: kite.DB, BUCKET: new lib.FileBucket(root) };
	let tick;
	t.mock.method(globalThis, "setInterval", (run) => ((tick = run), 0));
	lib.startScheduler(env)();
	const walk = nextOf(kite, env.BUCKET.halfWritten, "find");
	const look = nextOf(kite, env.BUCKET.halfWritten, "clear");
	// Two o'clock at night, and every five minutes after it: twelve looks in the first hour, and the one that ends it.
	tick();
	await walk();
	for (let looks = 1; looks <= 13; looks++) {
		ahead += 5 * MINUTE;
		kite.wait(5 * MINUTE);
		assert.ok(existsSync(file), `before look ${looks}`);
		tick();
		assert.equal(await look(), looks === 13 ? 1 : 0, `look ${looks}`);
	}
	assert.deepEqual([existsSync(file), walks], [false, 1]);
});

test(
	"a file this process still writes is left alone, however slow it is and whatever the clock says",
	LIMIT,
	async (t) => {
		const { env, cutOff, age, wait, night, kite } = await halfWritten(t);
		const slow = await cutOff("backups/large.json", 0, env.BUCKET);
		kite.wait(30 * DAY);
		assert.equal(await night(), 0);
		wait(20 * DAY);
		age(slow.file, 9 * DAY);
		assert.equal(await night(), 0);
		await slow.goOn("and whole");
		assert.equal(await (await env.BUCKET.get("backups/large.json")).text(), "half and whole");
	},
);

test("a file another process writes slowly is left alone when the clock jumps", LIMIT, async (t) => {
	const { cutOff, open, find, clear, wait, kite, clock } = await halfWritten(t);
	const other = await cutOff("backups/large.json", 0);
	kite.wait(30 * DAY);
	await find();
	assert.equal(await clear(), 0);
	for (let piece = 0; piece < 3; piece++) {
		wait(50 * MINUTE);
		await other.more("more ");
		assert.equal(await clear(), 0);
	}
	// Looks right after each other prove nothing, however far the clock was put, also with a walk between them.
	kite.wait(30 * DAY);
	clock.now += MINUTE;
	await find();
	assert.equal(await clear(), 0);
	await other.goOn("done");
	assert.equal(await (await open().get("backups/large.json")).text(), "half more more more done");
	// The name is gone by the next look, and that is no error.
	wait(HOUR);
	assert.equal(await clear(), 0);
});

test("a half written file of the future, by a clock that was put back, stays", LIMIT, async (t) => {
	const { cutOff, night, partials } = await halfWritten(t);
	await cutOff("inbound/a.eml", -20 * DAY);
	assert.equal(await night(), 0);
	assert.equal(partials().length, 1);
});

test("only half written files of its own are touched: no link, no other name, no object", LIMIT, async (t) => {
	const { cutOff, night, root, open, age, wait, find, clear } = await halfWritten(t);
	const good = await cutOff("inbound/good.eml", 9 * DAY);
	const outside = mkdtempSync(join(scratch, "outside-"));
	const old = (path) => (writeFileSync(path, "precious"), age(path, 90 * DAY), path);
	const kept = [
		old(join(outside, `a.eml.${UUID}.partial`)),
		old(join(root, "inbound", "a.partial")),
		old(join(root, "inbound", "a.eml.123.partial")),
		old(join(root, "inbound", `.${UUID}.partial`)),
		old(join(root, "inbound", `a.eml.${UUID}.partial.txt`)),
	];
	symlinkSync(outside, join(root, "linked"));
	symlinkSync(kept[0], join(root, "inbound", `b.eml.${UUID}.partial`));
	mkdirSync(join(root, "inbound", `c.eml.${UUID}.partial`));
	age(join(root, "inbound", `c.eml.${UUID}.partial`), 90 * DAY);
	// An attachment that somebody named like this, in the keys of older releases.
	const named = `attachments/m/notes.${UUID}.partial`;
	await open().put(named, "mine");
	for (const end of ["", ".meta.json"]) age(join(root, named + end), 90 * DAY);
	// The same with the server stopped before its description was written, and its copy in a backup.
	const sent = `attachments/m/a/notes.${UUID}.partial`;
	for (const key of [sent, `backups/objects/bak_1/files/${sent}`]) {
		mkdirSync(join(root, key, ".."), { recursive: true });
		kept.push(old(join(root, key)));
	}
	// A new attachment has no name of its own in its key.
	const attachment = await cutOff("attachments/m/b", 9 * DAY);
	assert.equal(await night(), 2);
	assert.ok(!existsSync(good.file) && !existsSync(attachment.file));
	for (const path of kept) assert.equal(readFileSync(path, "utf8"), "precious", path);
	assert.equal(await (await open().get(named)).text(), "mine");
	assert.ok(existsSync(join(root, "inbound", `c.eml.${UUID}.partial`)));
	// A folder that becomes a link after the walk.
	const moved = await cutOff("moved/d.eml", 9 * DAY);
	await find();
	assert.equal(await clear(), 0);
	renameSync(join(root, "moved"), join(outside, "moved"));
	symlinkSync(join(outside, "moved"), join(root, "moved"));
	wait(HOUR);
	assert.equal(await clear(), 0);
	assert.ok(existsSync(moved.file));
});

test("a folder that cannot be read keeps none of the others from being cleared", LIMIT, async (t) => {
	const { cutOff, night, partials, root } = await halfWritten(t);
	const closed = await cutOff("closed/a.eml", 9 * DAY);
	await cutOff("inbound/b.eml", 9 * DAY);
	const { opendir } = fsPromises;
	t.mock.method(fsPromises, "opendir", async (path, ...args) => {
		if (path === join(root, "closed")) throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
		return opendir(path, ...args);
	});
	syncBuiltinESMExports();
	t.after(() => (t.mock.restoreAll(), syncBuiltinESMExports()));
	const warn = t.mock.method(console, "warn", () => {});
	assert.equal(await night(), 1);
	assert.deepEqual(partials(), [closed.name]);
	const said = warn.mock.calls.filter(({ arguments: [line] }) => String(line).includes("half_written_unreadable"));
	assert.equal(said.length, 1);
});

test(
	"no half written file is cleared while the database stands half restored, nor for a week after",
	LIMIT,
	async (t) => {
		const { cutOff, env, night, wait, kite, partials } = await halfWritten(t);
		const id = await kite.backUp();
		await cutOff("inbound/a.eml", 9 * DAY);
		await restoreHalfway(kite, id);
		const { job } = await lib.readRestoreJob(kite.env.BUCKET);
		const say = (patch) => env.BUCKET.put(RESTORE_JOB, JSON.stringify({ ...job, ...patch }));
		await say({ status: "failed", needsRecovery: true, finishedAt: new Date(Date.now() - 30 * DAY).toISOString() });
		assert.equal(await night(), 0);
		await say({ status: "completed", needsRecovery: false, finishedAt: new Date().toISOString() });
		assert.equal(await night(), 0);
		assert.equal(partials().length, 1);
		wait(7 * DAY);
		assert.equal(await night(), 1);
	},
);

test("a half written file is in no list, so in no backup and no size", LIMIT, async (t) => {
	const { cutOff, open } = await halfWritten(t);
	await open().put("inbound/whole.eml", "mail");
	await cutOff("inbound/a.eml", 9 * DAY);
	const { objects } = await open().list();
	assert.deepEqual(
		objects.map(({ key, size }) => [key, size]),
		[["inbound/whole.eml", 4]],
	);
});
