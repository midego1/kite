import assert from "node:assert/strict";
import test from "node:test";
import { app, outageFixture } from "./support/storage-outage.mjs";

/**
 * A draft that two writers have open. A save names the versions it was made on, and the server refuses it when the
 * draft holds another one by now; a save that names none goes over it, as every client did before.
 */
const WORDS = { mailboxId: "mbx", from: "owner@example.com", to: "sam@example.net", subject: "The plan" };
const saved = (text) => ({ ...WORDS, text, html: `<p>${text}</p>` });
/** The version a browser works out for what it sends. */
const sentVersion = ({ from, to, cc, bcc, subject, text, html }) =>
	app.draftVersion({ fromAddr: from, toAddr: to, ccAddr: cc, bccAddr: bcc, subject, textBody: text, htmlBody: html });

async function fixture(t) {
	const kite = await outageFixture(t);
	const created = await kite.post(app.draftCreateRoute, saved("First"));
	const { id } = created.body.draft;
	const call = async (route, method, body, search = "", params = {}) => {
		const response = await route(
			new Request(`https://kite.test/api/drafts/${id}${search}`, {
				method,
				headers: { "Content-Type": "application/json", Origin: "https://kite.test" },
				body: body && JSON.stringify(body),
			}),
			{ params: Promise.resolve({ id, ...params }) },
		);
		return { status: response.status, body: await response.json() };
	};
	return {
		...kite,
		id,
		call,
		save: (body, expected) => call(app.draftSaveRoute, "PATCH", expected ? { ...body, expected } : body),
		open: async () => (await call(app.draftOpenRoute, "GET")).body.draft,
		text: () => kite.all("SELECT text_body AS text FROM messages WHERE id = ?", id)[0]?.text,
	};
}

test("a save made on an older version is refused, and says what the draft holds now", async (t) => {
	const { open, save, text } = await fixture(t);
	const { version } = await open();
	assert.equal(version, sentVersion(saved("First")));
	assert.equal((await save(saved("From the phone"), [version])).status, 200);

	const refused = await save(saved("From the desk"), [version]);
	assert.equal(refused.status, 409);
	assert.equal(refused.body.code, "DRAFT_CHANGED");
	assert.equal(refused.body.version, sentVersion(saved("From the phone")));
	assert.equal(text(), "From the phone");

	// "Keep mine": the same save again, now knowing what it goes over.
	assert.equal((await save(saved("From the desk"), [version, refused.body.version])).status, 200);
	assert.equal(text(), "From the desk");
});

test("a save that names no version goes over the draft, as before", async (t) => {
	const { save, text } = await fixture(t);
	assert.equal((await save(saved("One"))).status, 200);
	assert.equal((await save(saved("Two"))).status, 200);
	assert.equal(text(), "Two");
});

test("the same request twice, or a save after one whose answer was lost, is not another writer", async (t) => {
	const { open, save, text } = await fixture(t);
	const { version } = await open();
	for (const status of [200, 200]) assert.equal((await save(saved("Second"), [version])).status, status);
	// The browser never heard of "Second", but knows that it asked for it.
	assert.equal((await save(saved("Third"), [version, sentVersion(saved("Second"))])).status, 200);
	assert.equal(text(), "Third");
	// "Second" arrives once more, long after: it was made on "First".
	assert.equal((await save(saved("Second"), [version])).status, 409);
	assert.equal(text(), "Third");
});

test("the browser and the server name the same words the same", async (t) => {
	const { open, save } = await fixture(t);
	let { version } = await open();
	const bodies = [
		{ ...saved("Zoë 😀 \ud83d half"), from: "Owner Name <Owner@Example.com>" },
		{ ...WORDS, subject: "", text: "", html: "" },
		{ ...saved("Quotes \" ' \\ and \u2028 lines\r\n\t"), cc: "a@example.net, B <b@example.net>", bcc: "c@example.net" },
	];
	for (const body of bodies) {
		assert.equal((await save(body, [version])).status, 200);
		assert.equal((await open()).version, sentVersion(body));
		version = sentVersion(body);
	}
	assert.notEqual(sentVersion({ ...WORDS, text: "ab" }), sentVersion({ ...WORDS, subject: "The plana", text: "b" }));
});

test("a removed file takes its picture out of the stored draft, which is no other version", async (t) => {
	const { open, save, call, id, database } = await fixture(t);
	database.db
		.prepare(
			`INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, disposition, content_id, created_at)
			 VALUES ('att_logo', ?, 'logo.png', 'image/png', 3, 'attachments/x/att_logo', 'inline', 'logo@kite', 1)`,
		)
		.run(id);
	const html = '<p>Look</p><img alt="" src="cid:logo@kite"><p>there</p>';
	assert.equal((await save({ ...WORDS, text: "Look there", html }, [(await open()).version])).status, 200);
	const { version } = await open();
	assert.equal((await call(app.draftFileRoute, "DELETE", undefined, "", { attachmentId: "att_logo" })).status, 200);
	assert.doesNotMatch((await open()).htmlBody, /cid:/);
	assert.equal((await save(saved("On from there"), [version])).status, 200);
});

test("a change between the save's read and its write is not lost either", async (t) => {
	const { open, save, text, database, id } = await fixture(t);
	const { version } = await open();
	const prepare = database.prepare.bind(database);
	let raced = false;
	t.mock.method(database, "prepare", (sql) => {
		if (!raced && /^update "messages" set "mailbox_id"/i.test(sql)) {
			raced = true;
			database.db.prepare("UPDATE messages SET text_body = 'Meanwhile' WHERE id = ?").run(id);
		}
		return prepare(sql);
	});
	const refused = await save(saved("Late"), [version]);
	assert.equal(raced, true);
	assert.equal(refused.status, 409);
	assert.equal(text(), "Meanwhile");
});

test("a refused save leaves the HTML a large draft has in the storage", async (t) => {
	const { save, database, id, all, objects } = await fixture(t);
	objects.put(`bodies/${id}.html`, "<p>Large</p>");
	database.db
		.prepare("UPDATE messages SET html_body = NULL, html_body_key = ?, body_size = 12 WHERE id = ?")
		.run(`bodies/${id}.html`, id);
	const key = () => all("SELECT html_body_key AS key FROM messages WHERE id = ?", id)[0].key;
	const refused = await save({ ...WORDS, text: "Short" }, ["another"]);
	assert.equal(refused.status, 409);
	assert.equal(key(), `bodies/${id}.html`);
	assert.equal((await save({ ...WORDS, text: "Short" }, [refused.body.version])).status, 200);
	assert.equal(key(), null);
});

test("after a send only the version that was sent is deleted", async (t) => {
	const { open, save, call, text } = await fixture(t);
	const { version } = await open();
	await save(saved("From the phone"), [version]);
	const kept = await call(app.draftRoute, "DELETE", undefined, `?expected=${version}`);
	assert.equal(kept.body.code, "DRAFT_CHANGED");
	assert.equal(text(), "From the phone");
	const now = (await open()).version;
	assert.equal((await call(app.draftRoute, "DELETE", undefined, `?expected=${version}&expected=${now}`)).status, 200);
	assert.equal(text(), undefined);
});

test("a change between the delete's look and the delete itself stays", async (t) => {
	const { open, call, text, database, id } = await fixture(t);
	const { version } = await open();
	const prepare = database.prepare.bind(database);
	let raced = false;
	t.mock.method(database, "prepare", (sql) => {
		if (!raced && /^delete from "messages"/i.test(sql)) {
			raced = true;
			database.db.prepare("UPDATE messages SET text_body = 'Meanwhile' WHERE id = ?").run(id);
		}
		return prepare(sql);
	});
	const refused = await call(app.draftRoute, "DELETE", undefined, `?expected=${version}`);
	assert.equal(raced, true);
	assert.deepEqual([refused.status, refused.body.code], [409, "DRAFT_CHANGED"]);
	assert.equal(text(), "Meanwhile");
});

test("a new draft is answered with the version it is read back with", async (t) => {
	const { post } = await fixture(t);
	const { draft } = (await post(app.draftCreateRoute, { ...saved("Quoted"), cc: "" })).body;
	assert.equal(draft.version, sentVersion(saved("Quoted")));
});

test("a broken picture the save leaves out makes no other version, also with a > in its text", async (t) => {
	const { open, save } = await fixture(t);
	const body = { ...WORDS, text: "a b", html: '<p>a</p><img alt="x > y" src="cid:missing"><p>b</p>' };
	const answer = await save(body, [(await open()).version]);
	assert.equal(answer.status, 200);
	const stored = await open();
	assert.doesNotMatch(stored.htmlBody, /cid:/);
	assert.equal(stored.version, sentVersion(body));
	assert.equal(answer.body.draft.version, stored.version);
	const other = (alt) => sentVersion({ ...WORDS, html: `<img alt="${alt}" src="https://example.com/a.png">` });
	assert.notEqual(other("one"), other("two"), "a picture that is no file of the draft is part of its words");
	const started = performance.now();
	sentVersion({ ...WORDS, html: '<img "'.repeat(200_000) });
	assert.ok(performance.now() - started < 2_000, "however broken the HTML is");
});
