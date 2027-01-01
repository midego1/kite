import assert from "node:assert/strict";
import test from "node:test";
import { app, outageFixture, SECOND } from "./support/storage-outage.mjs";

/**
 * A file goes to a storage that takes it and then says nothing. The upload ends after a while and says so, a slow line
 * gets all the time it needs as long as the file moves, and nothing of an upload that was ended stays behind.
 */
const settle = async () => {
	for (let turn = 0; turn < 40; turn += 1) await new Promise(setImmediate);
};

/**
 * The clock never runs ahead of the work: waits until the store is as far as the test says. By the real clock (only
 * `setTimeout` is the test's own), because a busy machine can take many turns for one write to disk.
 */
async function until(reached, what) {
	for (const start = performance.now(); performance.now() - start < 30_000;) {
		if (await reached()) return;
		await new Promise(setImmediate);
	}
	assert.fail(`never: ${what}`);
}

async function fixture(t) {
	const kite = await outageFixture(t, { timers: ["setTimeout"] });
	const words = { mailboxId: "mbx", from: "owner@example.com", to: "sam@example.net", subject: "Files", text: "Hi" };
	const { id } = (await kite.post(app.draftCreateRoute, words)).body.draft;
	const upload = (size) => {
		const body = new FormData();
		body.append("attachments", new File([new Uint8Array(size)], "plan.pdf", { type: "application/pdf" }));
		const request = new Request(`https://kite.test/api/drafts/${id}/attachments`, {
			method: "POST",
			headers: { Origin: "https://kite.test" },
			body,
		});
		const upload = { answer: null };
		void app.draftFilesRoute(request, { params: Promise.resolve({ id }) }).then(async (response) => {
			upload.answer = { status: response.status, body: await response.json() };
		});
		return upload;
	};
	const pass = async (ms) => {
		await settle();
		t.mock.timers.tick(ms);
		await settle();
	};
	const answered = async (upload, status) => {
		await until(() => upload.answer, "an answer");
		assert.equal(upload.answer.status, status, JSON.stringify(upload.answer));
	};
	const left = () => ({
		rows: kite.all("SELECT id FROM message_attachments").length,
		objects: [...kite.state.objects.keys()].filter((key) => key.includes("/attachments/")).length,
	});
	const deletes = () => kite.waiting.filter(({ body }) => body.kind === "mail.delete_objects");
	return { ...kite, id, upload, pass, answered, left, deletes };
}

test("a storage that hangs ends the upload as one to try again, with nothing left of the file", async (t) => {
	const { state, upload, pass, answered, left, deletes } = await fixture(t);
	state.outage = "hang";
	const hanging = upload(2_000);
	await until(() => state.storeRequests > 0, "the file on its way");
	await pass(10 * SECOND);
	assert.equal(hanging.answer, null, "it gets its time");
	await pass(SECOND);
	await answered(hanging, 503);
	assert.equal(hanging.answer.body.code, "STORAGE_OUT_OF_REACH");
	assert.deepEqual(left(), { rows: 0, objects: 0 });
	assert.equal(deletes().length, 1, "what the storage may still make of it is looked for later");

	state.outage = null;
	const again = upload(2_000);
	await answered(again, 200);
	assert.deepEqual(left(), { rows: 1, objects: 1 });
});

test("a large file on a slow line is waited for as long as it moves", async (t) => {
	const { state, upload, pass, answered, left } = await fixture(t);
	let taken = 0;
	let next = () => {};
	state.receive = async (stream) => {
		const chunks = [];
		for await (const chunk of stream) {
			chunks.push(chunk);
			await new Promise((resolve) => {
				next = resolve;
				taken += 1;
			});
		}
		return Buffer.concat(chunks);
	};
	const slow = upload(4_000_000);
	const pieces = Math.ceil(4_000_000 / 65_536);
	// 64 KB every 20 seconds: twenty minutes for a file that would get 50 seconds if it could not be seen to move.
	for (let piece = 1; piece <= pieces; piece += 1) {
		await until(() => taken === piece, `piece ${piece}`);
		await pass(20 * SECOND);
		assert.equal(slow.answer, null, `still going after ${piece} pieces`);
		next();
	}
	await answered(slow, 200);
	assert.deepEqual(left(), { rows: 1, objects: 1 });
	assert.equal([...state.objects.values()].at(-1).bytes.byteLength, 4_000_000);
});

test("a large file that stops moving half way is given up", async (t) => {
	const { state, upload, pass, answered, left } = await fixture(t);
	let taken = 0;
	state.receive = async (stream) => {
		for await (const chunk of stream) {
			taken += chunk.byteLength;
			if (taken > 1_000_000) await new Promise(() => {});
		}
	};
	const stopped = upload(4_000_000);
	await until(() => taken > 1_000_000, "half the file");
	await pass(49 * SECOND);
	assert.equal(stopped.answer, null);
	await pass(2 * SECOND);
	await answered(stopped, 503);
	assert.deepEqual(left(), { rows: 0, objects: 0 });
});

test("a file that arrives after its upload was given up is deleted", async (t) => {
	const { raw, database, upload, pass, answered, left } = await fixture(t);
	// The default store: a binding or a disk, which cannot be told to stop.
	database.db.exec("DELETE FROM storage_routes");
	app.clearStorageConfigCache();
	const put = raw.BUCKET.put.bind(raw.BUCKET);
	let land = null;
	raw.BUCKET.put = (...file) => new Promise((resolve) => (land = async () => resolve(await put(...file))));
	const hanging = upload(2_000);
	await until(() => land, "the file on its way");
	await pass(11 * SECOND);
	await answered(hanging, 503);
	const objects = async () => (await raw.BUCKET.list()).objects.length;
	const landing = land();
	await until(async () => (await objects()) === 1, "the late file");
	await landing;
	await until(async () => (await objects()) === 0, "its removal");
	assert.equal(left().rows, 0);
});

test("a storage that hangs on the second file and on every delete still gets its answer", async (t) => {
	const { raw, database, id, pass, left, deletes } = await fixture(t);
	database.db.exec("DELETE FROM storage_routes");
	app.clearStorageConfigCache();
	const put = raw.BUCKET.put.bind(raw.BUCKET);
	let puts = 0;
	raw.BUCKET.put = (...file) => ((puts += 1) === 1 ? put(...file) : new Promise(() => {}));
	raw.BUCKET.delete = () => new Promise(() => {});
	const body = new FormData();
	for (const name of ["one.pdf", "two.pdf"])
		body.append("attachments", new File([new Uint8Array(2_000)], name, { type: "application/pdf" }));
	let status = 0;
	void app
		.draftFilesRoute(
			new Request(`https://kite.test/api/drafts/${id}/attachments`, {
				method: "POST",
				headers: { Origin: "https://kite.test" },
				body,
			}),
			{ params: Promise.resolve({ id }) },
		)
		.then((response) => (status = response.status));
	await until(() => puts === 2, "the second file on its way");
	await pass(11 * SECOND);
	await until(() => status, "an answer");
	assert.equal(status, 503);
	assert.equal(left().rows, 0);
	assert.equal(new Set(deletes().flatMap(({ body: message }) => message.keys)).size, 2, "both are deleted later");
});
