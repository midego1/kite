import assert from "node:assert/strict";
import test from "node:test";
import { app, outageFixture } from "./support/storage-outage.mjs";

/**
 * The mark a draft carries for the composer (`data-kite-text-only`: its quote holds the text alone) where the server
 * handles the draft: the real send, undo and draft routes, with the provider and the mail store as stand-ins.
 */
const QUOTE =
	'<div data-kite-quote="true"><div data-kite-text-only="reply-msg_original" data-kite-text-only-as="1a2b3c4d">' +
	"On Monday, Sam wrote:</div><blockquote>The plan follows.</blockquote></div>";
// Words that only name the mark are the person's own and stay.
const HTML = `<p>Fine. data-kite-text-only="reply-x" is its name.</p>${QUOTE}`;
const MARKED = /<div data-kite-text-only="reply-msg_original"/;
const FINE = { from: "owner@example.com", to: "to@example.net", subject: "Re: The plan", text: "Fine.", html: HTML };

/** A send through the composer's route, with `undoSeconds` in which it can be taken back. */
async function send(kite, undoSeconds) {
	kite.database.db.exec(`UPDATE users SET undo_send_seconds = ${undoSeconds} WHERE id = 'owner'`);
	const answer = await kite.post(app.sendRoute, { ...FINE, mailboxId: "mbx" });
	assert.equal(answer.status, 200, JSON.stringify(answer.body));
	return answer.body.messageId;
}

const stored = (kite, id) => kite.all("SELECT status, html_body FROM messages WHERE id = ?", id)[0];

function assertLeftWithoutMark(html) {
	assert.doesNotMatch(html, /<div data-kite-text-only/);
	assert.match(html, /<div>On Monday, Sam wrote:<\/div><blockquote>The plan follows\./);
	assert.match(html, /data-kite-text-only="reply-x" is its name/);
}

test("what is sent leaves without the composer's mark, and so does the copy in Sent", async (t) => {
	const kite = await outageFixture(t);
	const id = await send(kite, 0);
	assert.equal(kite.state.sent.length, 1);
	assertLeftWithoutMark(kite.state.sent[0].html);
	assert.equal(stored(kite, id).status, "sent");
	assertLeftWithoutMark(stored(kite, id).html_body);
});

test("a send taken back keeps the mark in the draft, and leaves without it when its time has come", async (t) => {
	const kite = await outageFixture(t);
	const undone = await send(kite, 10);
	const back = await kite.post(app.undoRoute, { messageId: undone });
	assert.equal(back.status, 200, JSON.stringify(back.body));
	assert.equal(stored(kite, undone).status, "draft");
	assert.match(stored(kite, undone).html_body, MARKED);

	const id = await send(kite, 10);
	assert.match(stored(kite, id).html_body, MARKED);
	await kite.advance(60_000);
	assert.equal(kite.state.sent.length, 1);
	assertLeftWithoutMark(kite.state.sent[0].html);
	assertLeftWithoutMark(stored(kite, id).html_body);
});

test("a forward of a mail with a file is refused after a moment when the storage takes the request and says nothing", async (t) => {
	const kite = await outageFixture(t);
	const { messageId } = await app.sendEmail(kite.env, {
		userId: "owner",
		mailboxId: "mbx",
		...FINE,
		attachments: [{ filename: "b.txt", type: "text/plain", content: new TextEncoder().encode("the file").buffer }],
	});
	const forward = () => kite.post(app.draftCreateRoute, { mailboxId: "mbx", ...FINE, forwardOfMessageId: messageId });
	// The limits of ten seconds and more run out at once; the test's own waiting is shorter and runs as it is.
	const real = globalThis.setTimeout;
	t.mock.method(globalThis, "setTimeout", (run, ms, ...rest) => real(run, ms >= 10_000 ? 50 : ms, ...rest));
	kite.setOutage("hang");
	const answer = await Promise.race([forward(), new Promise((resolve) => real(resolve, 5_000, "still waiting"))]);
	assert.notEqual(answer, "still waiting");
	assert.equal(answer.status, 503, JSON.stringify(answer.body));
	assert.match(answer.body.error, /file storage cannot be reached/);
	assert.equal(kite.all("SELECT id FROM messages WHERE status = 'draft'").length, 0);

	kite.setOutage(null);
	assert.equal((await forward()).status, 200);
});
