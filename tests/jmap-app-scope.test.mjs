import assert from "node:assert/strict";
import test from "node:test";
import {
	emailSetGate,
	jmapCallerMay,
	jmapMethodRefusal,
	jmapSender,
	jmapSendsAsConnected,
} from "../src/lib/jmap/app-scope-utils.ts";

// The app scopes on JMAP (docs/app-sign-in.md): keys and app passwords (no `app`) may do everything JMAP offers, an
// app token only what its grant holds, and never a module's methods. tests/app-oauth.test.mjs runs the same rules
// through the JMAP handler.

const key = { userId: "user-1" };
const reader = { userId: "user-1", app: { scopes: ["mail:read"] } };
const organizer = { userId: "user-1", app: { scopes: ["mail:read", "mail:organize"] } };
const sender = { userId: "user-1", app: { scopes: ["mail:read", "mail:send"] } };

test("jmapCallerMay: a key may do everything, an app only its scopes", () => {
	for (const scope of ["mail:read", "mail:organize", "mail:send"]) assert.equal(jmapCallerMay(key, scope), true);
	assert.equal(jmapCallerMay(reader, "mail:read"), true);
	assert.equal(jmapCallerMay(reader, "mail:organize"), false);
	assert.equal(jmapCallerMay(organizer, "mail:organize"), true);
	assert.equal(jmapCallerMay(organizer, "mail:send"), false);
});

test("jmapMethodRefusal: methods that write need their scope, module methods are refused for apps only", () => {
	for (const name of ["Mailbox/set", "Email/import", "Identity/set", "EmailSubmission/set", "Calendar/get"])
		assert.equal(jmapMethodRefusal(key, name), null, name);
	for (const name of ["Core/echo", "Email/get", "Email/query", "Email/set", "Mailbox/get", "Identity/get"])
		assert.equal(jmapMethodRefusal(reader, name), null, name);
	assert.deepEqual(jmapMethodRefusal(reader, "Mailbox/set"), {
		type: "forbidden",
		description: "This app was not allowed mail:organize",
	});
	assert.equal(jmapMethodRefusal(reader, "EmailSubmission/set")?.type, "forbidden");
	assert.equal(jmapMethodRefusal(organizer, "Mailbox/set"), null);
	// Not implemented yet, but already scoped: copying organizes, parsing only reads.
	assert.equal(jmapMethodRefusal(reader, "Email/copy")?.description, "This app was not allowed mail:organize");
	assert.equal(jmapMethodRefusal(sender, "Email/copy")?.type, "forbidden");
	assert.equal(jmapMethodRefusal(organizer, "Email/copy"), null);
	assert.equal(jmapMethodRefusal(reader, "Email/parse"), null);
	assert.equal(jmapMethodRefusal({ app: { scopes: ["mail:send"] } }, "Email/parse")?.type, "forbidden");
	assert.equal(jmapMethodRefusal(organizer, "Email/import")?.type, "forbidden");
	assert.equal(jmapMethodRefusal(sender, "Email/import"), null);
	assert.equal(jmapMethodRefusal(sender, "EmailSubmission/set"), null);
	const moduleMethod = jmapMethodRefusal(sender, "Calendar/get");
	assert.equal(moduleMethod?.type, "forbidden");
	assert.match(moduleMethod.description, /cannot call this method/);
});

test("emailSetGate: create needs send, update needs organize, and a sender may discard only drafts", () => {
	const draft = { status: "draft" };
	const received = { status: "received" };
	const keyGate = emailSetGate(key);
	assert.equal(keyGate.create, null);
	assert.equal(keyGate.update, null);
	assert.equal(keyGate.mayDestroy(received), true);

	const readerGate = emailSetGate(reader);
	assert.deepEqual(readerGate.create, { type: "forbidden", description: "This app was not allowed mail:send" });
	assert.deepEqual(readerGate.update, { type: "forbidden", description: "This app was not allowed mail:organize" });
	assert.equal(readerGate.mayDestroy(draft), false);
	assert.equal(readerGate.mayDestroy(received), false);

	const organizerGate = emailSetGate(organizer);
	assert.equal(organizerGate.update, null);
	assert.equal(organizerGate.create?.type, "forbidden");
	assert.equal(organizerGate.mayDestroy(received), true);

	const senderGate = emailSetGate(sender);
	assert.equal(senderGate.create, null);
	assert.equal(senderGate.update?.type, "forbidden");
	assert.equal(senderGate.mayDestroy(draft), true);
	assert.equal(senderGate.mayDestroy(received), false);
});

test("send-as (decision 8): only an app token with mail:send may use the user's connected accounts", () => {
	assert.equal(jmapSendsAsConnected(key), false);
	assert.equal(jmapSendsAsConnected(reader), false);
	assert.equal(jmapSendsAsConnected(organizer), false);
	assert.equal(jmapSendsAsConnected(sender), true);
	assert.deepEqual(jmapSender(sender, "me@gmail.com", "mailbox-1"), {
		userId: "user-1",
		from: "me@gmail.com",
		mailboxId: "mailbox-1",
		connectedAccounts: true,
	});
	assert.equal(jmapSender(key, "owner@example.com", "mailbox-1").connectedAccounts, false);
});
