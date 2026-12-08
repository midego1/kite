import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

// mboxrd quoting on both sides (ported from upstream Mailflare #324 and #346): a body line starting with
// `From ` must not split the message, and a quoted `>From ` line must come back unchanged after a re-import.

const { quoteMboxBody, splitMboxMessages } = await bundleModules("kite-mbox-quoting-", [
	["quoteMboxBody", "src/lib/export/mbox-quote-utils.ts"],
	["splitMboxMessages", "src/lib/import/mbox.ts"],
]);

/** One message framed the way the export writes it: a From line, headers, a blank line, the quoted body. */
const framed = (body, subject) =>
	["From MAILER-DAEMON Mon, 07 Dec 2026 10:00:00 GMT", `Subject: ${subject}`, "", quoteMboxBody(body), ""].join("\r\n");

const bodies = [
	"From the desk of the editor:\nhello",
	"Quoted:\n>From an earlier mail\n>>From one before that\nFrom here on\nend",
	"From\nnot a From line, no space after it\n From indented",
];

test("bodies with From lines survive an export and a re-import", () => {
	const mbox = bodies.map((body, index) => framed(body, `m${index}`)).join("\r\n");
	const messages = splitMboxMessages(mbox);
	assert.equal(messages.length, bodies.length);
	messages.forEach((message, index) => {
		assert.equal(message, `Subject: m${index}\n\n${bodies[index]}`);
	});
});

test("only lines that start with >*From are quoted", () => {
	assert.equal(quoteMboxBody("From a\n>From b\nx From c\n> From d"), ">From a\n>>From b\nx From c\n> From d");
	assert.equal(quoteMboxBody("line\r\nFrom crlf"), "line\r\n>From crlf");
});
