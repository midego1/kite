import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

/** The attachment list of a conversation's earlier and later messages, folded or open. */
const { listedAttachments } = await bundleModules(
	"kite-listed-attachments-",
	[["listedAttachments", "src/components/messages/inline-files-utils.ts"]],
	{ sourcemap: false },
);

const file = (id, disposition, contentId = null, type = "image/png", filename = `${id}.png`) => ({
	id,
	disposition,
	contentId,
	type,
	filename,
	size: 68,
});
const files = [
	file("sent", "attachment", "sent@x"),
	file("logo", "inline", "logo@x"),
	file("loose", "inline"),
	file("pdf", "inline", "pdf@x", "application/pdf", "pdf.pdf"),
];
const ids = (list) => list.map((attachment) => attachment.id);

test("an open message leaves out only the inline files its body shows", () => {
	assert.deepEqual(ids(listedAttachments(files, new Set(["logo", "sent"]))), ["sent", "loose", "pdf"]);
	assert.deepEqual(ids(listedAttachments(files, new Set())), ["sent", "logo", "loose", "pdf"]);
});

test("a folded message counts what it can never show, without reading its body", () => {
	assert.deepEqual(ids(listedAttachments(files, null, true)), ["sent", "loose", "pdf"]);
	// Plain text shows no file at all.
	assert.deepEqual(ids(listedAttachments(files, null, false)), ["sent", "logo", "loose", "pdf"]);
});
