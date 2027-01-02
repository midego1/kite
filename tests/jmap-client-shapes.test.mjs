import assert from "node:assert/strict";
import test from "node:test";
import { draftFixture } from "./support/jmap-draft.mjs";

/**
 * Mail as real clients create it over JMAP, up to the request to the sending provider: workmail-mcp
 * (internal/jmap/write.go, `draftEmail`), Frappe's mail app (suite/mail/jmap.py, `build_email_draft`) and Kurrier
 * (packages/jmap/src/protocol/submission.ts). They give a reply's headers, and Frappe a plain subject, as `header:`
 * properties.
 */
const PARENT = "x@example.net";
const ROOT = "a@example.net";
const FROM = "owner@example.com";
const TO = "maya@example.net";
const DRAFTS = "mbx~drafts";
const IDENTITY = `mbx~${FROM}`;

const workmail = (more) => ({
	mailboxIds: { [DRAFTS]: true },
	from: [{ email: FROM }],
	subject: "Re: Report",
	to: [{ email: TO }],
	textBody: [{ partId: "text", type: "text/plain" }],
	htmlBody: [{ partId: "html", type: "text/html" }],
	bodyValues: { text: { value: "Thanks" }, html: { value: "<p>Thanks</p>" } },
	"header:In-Reply-To": `<${PARENT}>`,
	"header:References": `<${ROOT}> <${PARENT}>`,
	...more,
});

const value = (text) => ({ value: text, charset: "utf-8", isTruncated: false });
const frappe = (more) => ({
	mailboxIds: { [DRAFTS]: true },
	keywords: { $draft: true, $seen: true },
	from: [{ name: "Owner", email: FROM }],
	to: [{ name: null, email: TO }],
	"header:Subject": "Re: Report",
	sentAt: "2026-01-02T03:04:05Z",
	"header:Message-ID": "<frappe-1@example.com>",
	"header:User-Agent": "Frappe Mail v1.0.0 (Frappe v16.0.0)",
	"header:X-Mailer": "Frappe Mail v1.0.0",
	"header:X-Mail-Queue": "queue-1",
	"header:In-Reply-To": `<${PARENT}>`,
	bodyValues: { text: value("Thanks"), html: value("<p>Thanks</p>") },
	bodyStructure: {
		type: "multipart/alternative",
		subParts: [
			{ partId: "text", type: "text/plain; format=flowed" },
			{ partId: "html", type: "text/html" },
		],
	},
	...more,
});

const kurrier = (more) => ({
	mailboxIds: { [DRAFTS]: true },
	keywords: { $draft: true },
	from: [{ email: FROM, name: "Owner" }],
	to: [{ email: TO }],
	subject: "Re: Report",
	bodyStructure: {
		type: "multipart/alternative",
		subParts: [
			{ partId: "text", type: "text/plain" },
			{ partId: "html", type: "text/html" },
		],
	},
	bodyValues: { text: { value: "Thanks" }, html: { value: "<p>Thanks</p>" } },
	"header:In-Reply-To:asMessageIds": [PARENT],
	"header:References:asMessageIds": [ROOT, PARENT],
	...more,
});

async function fixture(t) {
	const base = await draftFixture(t);
	base.database.db
		.prepare(
			`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, created_at, provider_message_id, thread_id)
			VALUES ('m-1', 'owner', 'mbx', 'inbound', ?, ?, 'Report', 'See it', 'received', 1, ?, 'thr-1')`,
		)
		.run(TO, FROM, `<${PARENT}>`);
	const sent = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		assert.equal(String(url), "https://api.resend.com/emails");
		sent.push(JSON.parse(init.body));
		return Response.json({ id: `resend-${sent.length}` });
	});
	const submission = (emailId) => ({ accountId: "owner", create: { s: { identityId: IDENTITY, emailId } } });
	/** Saves the draft, reads it back and sends it, as a client with separate requests does. */
	const saveAndSend = async (email) => {
		const [[, set]] = await base.calls([["Email/set", { accountId: "owner", create: { d: email } }, "c"]]);
		assert.deepEqual(set.notCreated, {});
		const { id } = set.created.d;
		const [[, { list }]] = await base.calls([["Email/get", { accountId: "owner", ids: [id] }, "g"]]);
		const [[, submitted]] = await base.calls([["EmailSubmission/set", submission(id), "s"]]);
		assert.deepEqual(submitted.notCreated, {});
		return { draft: list[0], sent: sent.at(-1) };
	};
	return { ...base, sent, submission, saveAndSend };
}

const threadHeaders = ({ headers }) => [headers?.["In-Reply-To"], headers?.References];
const IN_THREAD = [`<${PARENT}>`, `<${ROOT}> <${PARENT}>`];

test("workmail-mcp: a reply with raw In-Reply-To and References stays in its conversation, saved and sent", async (t) => {
	const { saveAndSend } = await fixture(t);
	const { draft, sent } = await saveAndSend(workmail());
	assert.deepEqual([draft.inReplyTo, draft.references, draft.threadId], [[PARENT], [ROOT, PARENT], "thr-1"]);
	assert.deepEqual([sent.subject, sent.to], ["Re: Report", [TO]]);
	assert.deepEqual(threadHeaders(sent), IN_THREAD);
});

test("Frappe: a reply keeps its conversation and its subject, plain or not", async (t) => {
	const { saveAndSend } = await fixture(t);
	const named = { "header:Subject": undefined, subject: "Re: Überblick" };
	for (const [email, subject] of [
		[frappe(), "Re: Report"],
		[frappe(named), "Re: Überblick"],
	]) {
		const { draft, sent } = await saveAndSend(email);
		assert.deepEqual([draft.subject, draft.inReplyTo, draft.threadId], [subject, [PARENT], "thr-1"]);
		assert.deepEqual(draft.messageId, ["frappe-1@example.com"]);
		assert.deepEqual([sent.subject, sent.to], [subject, [TO]]);
		assert.equal(threadHeaders(sent)[0], IN_THREAD[0]);
	}
});

test("Kurrier: a reply created and sent in one request stays in its conversation", async (t) => {
	const { calls, submission, sent, database } = await fixture(t);
	const responses = await calls([
		["Email/set", { accountId: "owner", create: { mail: kurrier() } }, "email-set"],
		[
			"EmailSubmission/set",
			{
				...submission("#mail"),
				onSuccessUpdateEmail: { "#s": { mailboxIds: { "mbx~sent": true }, "keywords/$draft": null } },
			},
			"submission-set",
		],
	]);
	assert.deepEqual(responses[0][1].notCreated, {});
	assert.deepEqual(responses[1][1].notCreated, {});
	assert.deepEqual([sent[0].subject, ...threadHeaders(sent[0])], ["Re: Report", ...IN_THREAD]);
	const row = database.db.prepare("SELECT thread_id AS thread FROM messages WHERE status = 'sent'").get();
	assert.equal(row.thread, "thr-1");
});
