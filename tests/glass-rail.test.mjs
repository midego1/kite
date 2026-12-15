import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

const { mailboxFilterHref, railTint, splitSwatch } = await bundleModules("kite-glass-rail-", [
	["mailboxFilterHref, railTint, splitSwatch", "src/components/glass/rail-utils.ts"],
]);

test("choosing a mailbox keeps the folder on screen and closes the open message", () => {
	for (const view of ["inbox", "starred", "snoozed", "sent", "drafts", "archived", "spam", "trash"]) {
		assert.equal(mailboxFilterHref(`/${view}`), `/${view}`);
		assert.equal(mailboxFilterHref(`/${view}/message-1`), `/${view}`);
	}
});

test("choosing a mailbox from a user folder or another page goes to the Inbox", () => {
	for (const path of ["/folders/abc", "/folders/abc/message-1", "/for-you", "/inboxes", "/"])
		assert.equal(mailboxFilterHref(path), "/inbox", path);
});

test("a chosen colour is tinted by the rail's own share, and no colour stays none", () => {
	assert.equal(
		railTint("#dc2626"),
		"color-mix(in srgb, #dc2626 var(--rail-swatch-share, 100%), var(--rail-swatch-toward, #fff))",
	);
	assert.equal(railTint(undefined), undefined);
});

test("the All mailboxes swatch splits into at most three colours", () => {
	assert.equal(splitSwatch([]), undefined);
	assert.equal(splitSwatch(["#111111"]), railTint("#111111"));
	assert.equal(
		splitSwatch(["#111111", "#222222"]),
		`linear-gradient(90deg, ${railTint("#111111")} 0% 50%, ${railTint("#222222")} 50% 100%)`,
	);
	assert.equal(splitSwatch(["#1", "#2", "#3", "#4"]).split("color-mix").length - 1, 3);
});
