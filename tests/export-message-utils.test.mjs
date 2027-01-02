import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

const { unreadExportMessage, textOnlyExportMessage } = await bundleModules("kite-export-message-", [
	["unreadExportMessage", "src/lib/export/export-message-utils.ts"],
	["textOnlyExportMessage", "src/lib/export/export-message-utils.ts"],
]);

test("a refused export names how many messages were still unread, and that nothing was downloaded", () => {
	assert.match(unreadExportMessage(1), /1 message still had .*Nothing was downloaded/);
	assert.match(unreadExportMessage(12), /12 messages still had .*Nothing was downloaded/);
});

test("a finished export says how many messages are text only, and nothing when it is complete", () => {
	assert.match(textOnlyExportMessage("1", null), /1 message is in it as plain text only/);
	assert.match(textOnlyExportMessage("3", null), /3 messages are in it as plain text only/);
	assert.match(textOnlyExportMessage(null, "1"), /1 message .* its formatted version could not be read from storage/);
	assert.match(textOnlyExportMessage("2", "1"), /3 messages .* of 2 is no longer in storage, and that of 1 could not/);
	for (const complete of [null, "", "0", "-1", "1.5", "many"])
		assert.equal(textOnlyExportMessage(complete, complete), null);
});
