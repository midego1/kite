import assert from "node:assert/strict";
import test from "node:test";
import { app, outageFixture } from "./support/storage-outage.mjs";

/**
 * The reader shows a large imported mail as text while the mail storage does not hand over its HTML. The answer has to
 * say so, or a reply or a forward made from it quotes the text alone and nobody knows: the real import, the reader's two
 * routes and the storage router, with a store that fails on order.
 */
const HTML = `<p>Dear <b>Sam</b>, the plan follows.</p>${"<p>One more line of the plan.</p>".repeat(700)}`;

function mail(id, html) {
	return [
		"From: Sam <sam@example.net>",
		"To: Owner <owner@example.com>",
		`Subject: The plan ${id}`,
		`Message-ID: <${id}@example.net>`,
		"Date: Mon, 02 Mar 2026 08:00:00 +0000",
		"MIME-Version: 1.0",
		`Content-Type: text/${html ? "html" : "plain"}; charset=utf-8`,
		"",
		html ?? "Only text, as it was written.",
		"",
	].join("\r\n");
}

async function fixture(t, html = HTML, options) {
	const kite = await outageFixture(t, options);
	const result = await app.importMessagesToMailbox(kite.env, {
		userId: "owner",
		mailboxId: "mbx",
		messages: [{ filename: "plan.eml", raw: new TextEncoder().encode(mail("plan", html)).buffer }],
		destination: { type: "system", section: "inbox" },
	});
	assert.equal(result.imported, 1, JSON.stringify(result));
	const [{ id: messageId, key }] = kite.all("SELECT id, html_body_key AS key FROM messages");
	/** What the open message, the conversation and a Try again hand the composer. */
	const answers = async () => {
		const json = async (route, search) => {
			const response = await kite.get(route, { messageId }, search);
			assert.equal(response.status, 200);
			return response.json();
		};
		const { message } = await json(app.messageRoute);
		const { messages } = await json(app.threadRoute, "?detail=1");
		return [message, messages.find(({ id }) => id === messageId)].map(({ htmlBody, textBody, htmlBodyMissing }) => ({
			html: htmlBody,
			hasText: !!textBody?.trim(),
			missing: htmlBodyMissing,
		}));
	};
	return { ...kite, messageId, key, answers };
}

const both = (answer) => [answer, answer];

for (const runtime of ["node", "cloudflare"])
	for (const outage of ["blocked", "network", "config"])
		test(`while the storage is away the answer says that the HTML is missing for now (${runtime}, ${outage})`, async (t) => {
			const kite = await fixture(t, HTML, { runtime });
			assert.ok(kite.key, "the HTML is outside the row");
			kite.setOutage(outage);
			assert.deepEqual(await kite.answers(), both({ html: null, hasText: true, missing: "unavailable" }));
			kite.setOutage(null);
			for (const { html, missing } of await kite.answers()) {
				assert.match(html, /<b>Sam<\/b>/);
				assert.equal(missing, undefined);
			}
		});

for (const [name, lose] of [
	["gone", ({ objects, key }) => objects.remove(key)],
	["archived", ({ objects, key }) => objects.refuse(key)],
])
	test(`HTML that is ${name} for good is not promised for later`, async (t) => {
		const kite = await fixture(t);
		lose(kite);
		assert.deepEqual(await kite.answers(), both({ html: null, hasText: true, missing: "gone" }));
	});

for (const [name, html] of [
	["without HTML", null],
	["with its HTML in the row", "<p>Short <b>and</b> bold</p>"],
])
	test(`a mail ${name} is answered as before, also while the storage is away`, async (t) => {
		const kite = await fixture(t, html);
		assert.equal(kite.key, null);
		const before = await kite.answers();
		assert.deepEqual(before, both({ html: before[0].html, hasText: !html, missing: undefined }));
		assert.equal(!!before[0].html, !!html);
		kite.setOutage("network");
		assert.deepEqual(await kite.answers(), before);
	});
