import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

const { isHiddenDraft, isDraftMoveRefused } = await bundleModules("kite-draft-privacy-utils-", [
	["isHiddenDraft, isDraftMoveRefused", "src/lib/messages/draft-privacy-utils.ts"],
]);

test("a draft or template is hidden from everyone but its author", () => {
	for (const status of ["draft", "template"]) {
		assert.equal(isHiddenDraft({ status, userId: "author" }, "other"), true, status);
		assert.equal(isHiddenDraft({ status, userId: "author" }, "author"), false, status);
	}
	assert.equal(isHiddenDraft({ status: "received", userId: "author" }, "other"), false);
});

test("no status change moves a message into or out of drafts and templates", () => {
	for (const [from, to] of [
		["draft", "received"],
		["received", "draft"],
		["template", "trash"],
		["draft", "template"],
	])
		assert.equal(isDraftMoveRefused(from, to), true, `${from} to ${to}`);
	assert.equal(isDraftMoveRefused("draft", "draft"), false);
	assert.equal(isDraftMoveRefused("received", "archived"), false);
});
