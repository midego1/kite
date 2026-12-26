import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

const { objectClassOf, driveItemIdFromObjectKey } = await bundleModules("kite-object-classes-", [
	["objectClassOf, driveItemIdFromObjectKey", "src/lib/storage/object-classes-utils.ts"],
]);

test("an object's class follows its prefix, and an unlisted key stays on the default store", () => {
	for (const prefix of ["inbound", "imports", "drafts", "sent", "attachments", "jmap-uploads", "bodies"])
		assert.equal(objectClassOf(`${prefix}/one`), "mail", prefix);
	assert.equal(objectClassOf("drive/drv_1"), "drive");
	assert.equal(objectClassOf("backups/one.json"), "backups");
	for (const key of ["avatars/one", "health", "x/inbound/one", ""]) assert.equal(objectClassOf(key), "system", key);
});

test("a Drive key names its item, and no other key does", () => {
	assert.equal(driveItemIdFromObjectKey("drive/drv_1"), "drv_1");
	for (const key of ["drive/", "inbound/drv_1", ""]) assert.equal(driveItemIdFromObjectKey(key), null, key);
});
