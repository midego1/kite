import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

/**
 * A JMAP blob id names a client upload by the id `storeUpload` issued (adapted from Mailflare
 * 26c461ca, GHSA-2pwc). Anything else must never reach the bucket, and the buckets that turn a
 * key into a path or a URL refuse `.` and `..` segments on their own.
 */
const { readUpload, deleteUpload, storeUpload, FileBucket, objectPath, assertPlainObjectKey } = await bundleModules(
	"kite-jmap-upload-ids-",
	[
		["readUpload, deleteUpload, storeUpload", "src/lib/jmap/blobs.ts"],
		["FileBucket", "server/runtime/file-bucket.ts"],
		["objectPath", "src/lib/storage/s3-utils.ts"],
		["assertPlainObjectKey", "src/lib/storage/object-key-utils.ts"],
	],
);

const root = mkdtempSync(join(tmpdir(), "kite-jmap-upload-ids-"));
after(() => rmSync(root, { recursive: true, force: true }));

/** A bucket that records every key it is asked for and holds whatever was put. */
function recordingBucket() {
	const objects = new Map();
	const asked = [];
	return {
		asked,
		objects,
		async put(key, body, options) {
			asked.push(["put", key]);
			objects.set(key, { body, options });
		},
		async get(key) {
			asked.push(["get", key]);
			const stored = objects.get(key);
			if (!stored) return null;
			return {
				arrayBuffer: async () => stored.body,
				httpMetadata: stored.options?.httpMetadata,
				customMetadata: stored.options?.customMetadata,
			};
		},
		async delete(key) {
			asked.push(["delete", key]);
			objects.delete(key);
		},
	};
}

const contextFor = (userId, bucket) => ({ accountId: userId, auth: { userId }, env: { BUCKET: bucket } });

test("an upload id that storeUpload did not issue never reaches the bucket", async () => {
	const bucket = recordingBucket();
	const ctx = contextFor("user-a", bucket);
	bucket.objects.set("jmap-uploads/user-b/upl_secret", { body: new ArrayBuffer(3) });
	bucket.objects.set("inbound/raw.eml", { body: new ArrayBuffer(3) });

	for (const id of [
		"../user-b/upl_secret",
		"../../inbound/raw.eml",
		"upl_x/../../user-b/upl_secret",
		"upl_x/y",
		"..",
		"",
		"att_123",
	]) {
		assert.equal(await readUpload(ctx, id), null, id);
		await deleteUpload(ctx, id);
	}
	assert.deepEqual(bucket.asked, []);
	assert.equal(bucket.objects.size, 2);
});

test("the issued id reads and deletes only the caller's own upload", async () => {
	const bucket = recordingBucket();
	const own = contextFor("user-a", bucket);
	const stored = await storeUpload(own, new TextEncoder().encode("hello").buffer, "text/plain", "note.txt");
	const id = stored.blobId.slice(stored.blobId.indexOf("~") + 1);
	assert.match(id, /^upl_[\w-]+$/);

	const upload = await readUpload(own, id);
	assert.equal(new TextDecoder().decode(upload.content), "hello");
	assert.equal(upload.name, "note.txt");

	assert.equal(await readUpload(contextFor("user-b", bucket), id), null);
	await deleteUpload(own, id);
	assert.equal(await readUpload(own, id), null);
});

test("the file bucket refuses keys with dot segments", async () => {
	const bucket = new FileBucket(join(root, "bucket"));
	await bucket.put("jmap-uploads/user-b/upl_secret", "secret");
	// A read of such a key finds nothing rather than resolving it to another object.
	assert.equal(await bucket.get("jmap-uploads/user-a/../user-b/upl_secret"), null);
	assert.equal(await bucket.head("jmap-uploads/user-a/../user-b/upl_secret"), null);
	await assert.rejects(bucket.put("a/./b", "x"), /\. or \.\. segment/);
	await assert.rejects(bucket.delete("a/../b"), /\. or \.\. segment/);
	assert.equal(await (await bucket.get("jmap-uploads/user-b/upl_secret")).text(), "secret");
});

test("the S3 client refuses keys with dot segments and keeps dots inside a name", () => {
	const location = { bucket: "kite", addressing: "path" };
	assert.throws(() => objectPath(location, "jmap-uploads/a/../b"), /\. or \.\. segment/);
	assert.throws(() => objectPath({ ...location, addressing: "virtual" }, "./b"), /\. or \.\. segment/);
	assert.equal(objectPath(location, "attachments/m/report..v2.pdf"), "/kite/attachments/m/report..v2.pdf");
	assert.doesNotThrow(() => assertPlainObjectKey("bodies/abc.html"));
	assert.doesNotThrow(() => assertPlainObjectKey(".hidden/file"));
});
