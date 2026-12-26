import { expect, test, type APIRequestContext } from "@playwright/test";
import { STORAGE_STATE, SUPPORT_ADDRESS } from "./support/constants";
import { apiContext, confirmIdentity, deliverInbound, uniqueToken } from "./support/helpers";

type Invocation = [string, Record<string, unknown>, string];

const CORE = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];
const VACATION = "urn:ietf:params:jmap:vacationresponse";

let admin: APIRequestContext;
let client: APIRequestContext;
let keyId: string;
let headers: Record<string, string>;
let accountId: string;

test.beforeAll(async () => {
	admin = await apiContext(STORAGE_STATE);
	client = await apiContext();
	const { mailboxes } = (await (await admin.get("/api/mailboxes")).json()) as {
		mailboxes: { id: string; localPart: string; hostname: string }[];
	};
	const support = mailboxes.find((item) => `${item.localPart}@${item.hostname}` === SUPPORT_ADDRESS);
	expect(support, SUPPORT_ADDRESS).toBeDefined();
	await confirmIdentity(admin);
	const created = await admin.post("/api/api-keys", {
		data: { name: uniqueToken("jmap"), scopes: ["jmap"], mailboxIds: [support!.id] },
	});
	expect(created.status(), await created.text()).toBe(200);
	const { id, key } = (await created.json()) as { id: string; key: string };
	keyId = id;
	headers = { Authorization: `Bearer ${key}` };
	const session = await client.get("/jmap/session", { headers });
	expect(session.status(), await session.text()).toBe(200);
	accountId = ((await session.json()) as { primaryAccounts: Record<string, string> }).primaryAccounts[CORE[1]];
});

test.afterAll(async () => {
	await admin.delete(`/api/api-keys?id=${encodeURIComponent(keyId)}`);
	await client.dispose();
	await admin.dispose();
});

async function call(using: string[], methodCalls: unknown[]) {
	return client.post("/jmap/api", { headers, data: { using, methodCalls } });
}

test("a client that lists vacationresponse in using still syncs, and that extension's methods are unknown (upstream #155)", async () => {
	const response = await call(
		[...CORE, VACATION],
		[
			["Mailbox/get", { accountId, ids: null }, "m"],
			["VacationResponse/get", { accountId }, "v"],
		],
	);
	expect(response.status(), await response.text()).toBe(200);
	const { methodResponses } = (await response.json()) as { methodResponses: Invocation[] };
	expect(methodResponses.map(([name, , callId]) => [name, callId])).toEqual([
		["Mailbox/get", "m"],
		["error", "v"],
	]);
	expect((methodResponses[0][1].list as unknown[]).length).toBeGreaterThan(0);
	expect(methodResponses[1][1]).toEqual({ type: "unknownMethod" });
});

test("Email/get and Thread/get answer 200 ids with repeats once each (upstream #157)", async () => {
	const queried = await call(CORE, [["Email/query", { accountId, limit: 100 }, "q"]]);
	expect(queried.status(), await queried.text()).toBe(200);
	const stored = ((await queried.json()) as { methodResponses: Invocation[] }).methodResponses[0][1].ids as string[];
	expect(stored.length).toBeGreaterThan(1);
	const missing = Array.from({ length: 198 - stored.length }, (_, index) => `msg_missing_${index}`);
	// The repeats sit after the padding, so they fall into a later batch than the first copy.
	const requested = [...stored, ...missing, stored[0], stored[1]];
	expect(requested).toHaveLength(200);

	const got = await call(CORE, [["Email/get", { accountId, ids: requested, properties: ["id", "threadId"] }, "g"]]);
	expect(got.status(), await got.text()).toBe(200);
	const [[name, email]] = ((await got.json()) as { methodResponses: Invocation[] }).methodResponses;
	expect(name, JSON.stringify(email)).toBe("Email/get");
	const list = email.list as { id: string; threadId: string }[];
	expect(list.map((item) => item.id).sort()).toEqual([...stored].sort());
	expect(email.notFound).toEqual(missing);

	const threadIds = [...new Set(list.map((item) => item.threadId))];
	const threadRequest = [...threadIds, ...missing.slice(0, 150 - threadIds.length), threadIds[0]];
	const threads = await call(CORE, [["Thread/get", { accountId, ids: threadRequest }, "t"]]);
	expect(threads.status(), await threads.text()).toBe(200);
	const [[threadName, thread]] = ((await threads.json()) as { methodResponses: Invocation[] }).methodResponses;
	expect(threadName, JSON.stringify(thread)).toBe("Thread/get");
	const groups = thread.list as { id: string; emailIds: string[] }[];
	expect(groups.map((group) => group.id).sort()).toEqual([...threadIds].sort());
	const emailIds = groups.flatMap((group) => group.emailIds);
	expect(new Set(emailIds).size).toBe(emailIds.length);
});

test("Email/set accepts RFC 6901-escaped patch keys for a move and a flag (upstream #162)", async () => {
	const listed = await call(CORE, [["Mailbox/get", { accountId, ids: null, properties: ["id", "role"] }, "m"]]);
	expect(listed.status(), await listed.text()).toBe(200);
	const boxes = ((await listed.json()) as { methodResponses: Invocation[] }).methodResponses[0][1].list as {
		id: string;
		role: string | null;
	}[];
	const inbox = boxes.find((box) => box.role === "inbox")!.id;
	const archive = boxes.find((box) => box.role === "archive")!.id;
	expect(inbox).toContain("~");
	expect(archive).toContain("~");
	const escape = (token: string) => token.replace(/~/g, "~0").replace(/\//g, "~1");

	// Received mail, since a draft never moves out of Drafts (it is sent or destroyed instead).
	const { id } = await deliverInbound(admin, {
		from: `"Pointer" <pointer@outside.test>`,
		to: SUPPORT_ADDRESS,
		subject: uniqueToken("pointer"),
	});

	try {
		const moved = await call(CORE, [
			[
				"Email/set",
				{
					accountId,
					update: {
						[id]: {
							[`mailboxIds/${escape(inbox)}`]: null,
							[`mailboxIds/${escape(archive)}`]: true,
							"keywords/$flagged": true,
						},
					},
				},
				"u",
			],
			["Email/get", { accountId, ids: [id], properties: ["mailboxIds", "keywords"] }, "g"],
		]);
		expect(moved.status(), await moved.text()).toBe(200);
		const [[, update], [, got]] = ((await moved.json()) as { methodResponses: Invocation[] }).methodResponses;
		expect(update.notUpdated ?? {}, JSON.stringify(update)).toEqual({});
		expect(Object.keys(update.updated as Record<string, unknown>)).toEqual([id]);
		const [email] = got.list as { mailboxIds: Record<string, boolean>; keywords: Record<string, boolean> }[];
		expect(email.mailboxIds).toEqual({ [archive]: true });
		expect(email.keywords.$flagged).toBe(true);
	} finally {
		await call(CORE, [["Email/set", { accountId, destroy: [id] }, "x"]]);
	}
});

async function responses(methodCalls: unknown[]) {
	const response = await call(CORE, methodCalls);
	expect(response.status(), await response.text()).toBe(200);
	return ((await response.json()) as { methodResponses: Invocation[] }).methodResponses;
}

test("a client continues from its state with Email, Thread, Mailbox and Identity changes", async () => {
	const [[, start], [, identities]] = await responses([
		["Email/get", { accountId, ids: [] }, "s"],
		["Identity/get", { accountId }, "i"],
	]);
	const since = start.state as string;
	const { id } = await deliverInbound(admin, {
		from: `"Delta" <delta@outside.test>`,
		to: SUPPORT_ADDRESS,
		subject: uniqueToken("delta"),
	});
	try {
		const [[, emails], [, threads], [, mailboxes], [, got], [, identityChanges]] = await responses([
			["Email/changes", { accountId, sinceState: since }, "e"],
			["Thread/changes", { accountId, sinceState: since }, "t"],
			["Mailbox/changes", { accountId, sinceState: since }, "m"],
			[
				"Email/get",
				{ accountId, "#ids": { resultOf: "e", name: "Email/changes", path: "/created" }, properties: ["threadId"] },
				"g",
			],
			["Identity/changes", { accountId, sinceState: identities.state }, "c"],
		]);
		expect(emails.created).toContain(id);
		expect(emails.oldState).toBe(since);
		const threadId = (got.list as { id: string; threadId: string }[]).find((email) => email.id === id)!.threadId;
		expect(threads.created).toContain(threadId);
		expect((mailboxes.updated as string[]).some((box) => box.endsWith("~inbox"))).toBe(true);
		expect(mailboxes.updatedProperties).toEqual(["totalEmails", "unreadEmails", "totalThreads", "unreadThreads"]);
		expect(identityChanges).toMatchObject({ created: [], updated: [], destroyed: [], hasMoreChanges: false });

		// A flag is an update, read from the state the last answer gave.
		await responses([["Email/set", { accountId, update: { [id]: { "keywords/$flagged": true } } }, "u"]]);
		const [[, flagged]] = await responses([["Email/changes", { accountId, sinceState: emails.newState }, "f"]]);
		expect(flagged).toMatchObject({ created: [], updated: [id], destroyed: [] });

		// A state that was never issued, or a malformed maxChanges, is refused.
		const [[, refused], [, invalid]] = await responses([
			["Email/changes", { accountId, sinceState: "0000000000000000-1-000000000000" }, "r"],
			["Email/changes", { accountId, sinceState: since, maxChanges: 0 }, "x"],
		]);
		expect(refused).toMatchObject({ type: "cannotCalculateChanges" });
		expect(invalid).toMatchObject({ type: "invalidArguments" });
	} finally {
		await call(CORE, [["Email/set", { accountId, destroy: [id] }, "x"]]);
	}
});

test("a draft a mail app creates with bodyStructure opens in the web app with its text (issue #673)", async ({
	page,
}) => {
	const [[, listed]] = await responses([["Mailbox/get", { accountId, ids: null, properties: ["id", "role"] }, "m"]]);
	const drafts = (listed.list as { id: string; role: string | null }[]).find((box) => box.role === "drafts")!.id;
	const plain = uniqueToken("plain words");
	const rich = uniqueToken("rich words");
	const draft = (bodyStructure: Record<string, unknown>, bodyValues: Record<string, { value: string }>) => ({
		mailboxIds: { [drafts]: true },
		from: [{ email: SUPPORT_ADDRESS }],
		to: [{ email: "someone@outside.test" }],
		subject: uniqueToken("structured"),
		bodyStructure,
		bodyValues,
	});
	const [[, set]] = await responses([
		[
			"Email/set",
			{
				accountId,
				create: {
					text: draft({ type: "text/plain", partId: "t" }, { t: { value: plain } }),
					both: draft(
						{
							type: "multipart/alternative",
							subParts: [
								{ type: "text/plain", partId: "t" },
								{ type: "text/html", partId: "h" },
							],
						},
						{ t: { value: rich }, h: { value: `<p><b>${rich}</b></p>` } },
					),
				},
			},
			"c",
		],
	]);
	expect(set.notCreated, JSON.stringify(set)).toEqual({});
	const created = set.created as { text: { id: string }; both: { id: string } };
	try {
		const editor = page.getByRole("textbox", { name: "Message body" });
		await page.goto(`/drafts/${created.text.id}`);
		await expect(editor).toContainText(plain);
		await page.goto(`/drafts/${created.both.id}`);
		await expect(editor.locator("b")).toHaveText(rich);
	} finally {
		await responses([["Email/set", { accountId, destroy: [created.text.id, created.both.id] }, "x"]]);
	}
});

test("a mail app forwards an attachment by its blobId, and is told what Kite does not save", async () => {
	const [[, listed]] = await responses([["Mailbox/get", { accountId, ids: null, properties: ["id", "role"] }, "m"]]);
	const drafts = (listed.list as { id: string; role: string | null }[]).find((box) => box.role === "drafts")!.id;
	const content = uniqueToken("quarterly numbers");
	const subject = uniqueToken("forwarded");
	const { id } = await deliverInbound(admin, {
		from: `"Maya" <maya@outside.test>`,
		to: SUPPORT_ADDRESS,
		subject,
		attachments: [{ filename: "report.txt", contentType: "text/plain", content }],
	});
	const destroy = [id];
	try {
		const [[, got]] = await responses([["Email/get", { accountId, ids: [id], properties: ["attachments"] }, "g"]]);
		const [file] = (got.list as { attachments: { blobId: string }[] }[])[0].attachments;
		const draft = (attachments: unknown[]) => ({
			mailboxIds: { [drafts]: true },
			from: [{ email: SUPPORT_ADDRESS }],
			to: [{ email: "someone@outside.test" }],
			subject: `Fwd: ${subject}`,
			textBody: [{ partId: "t", type: "text/plain" }],
			bodyValues: { t: { value: "Forwarded" } },
			attachments,
		});
		const draftIds = async () => {
			const filter = { inMailbox: drafts, subject };
			const [[, query]] = await responses([["Email/query", { accountId, filter }, "q"]]);
			return query.ids as string[];
		};
		const missing = "att~att_missing";
		const create = {
			missing: draft([{ blobId: file.blobId }, { blobId: missing }]),
			replyTo: { ...draft([]), replyTo: [{ email: "else@outside.test" }] },
		};
		const [[, refused]] = await responses([["Email/set", { accountId, create }, "c"]]);
		expect(refused.created).toEqual({});
		expect(refused.notCreated).toMatchObject({
			missing: { type: "blobNotFound", notFound: [missing] },
			replyTo: { type: "invalidProperties", properties: ["replyTo"] },
		});
		expect(await draftIds()).toEqual([]);

		const [[, set]] = await responses([
			["Email/set", { accountId, create: { ok: draft([{ blobId: file.blobId }]) } }, "c"],
		]);
		expect(set.notCreated, JSON.stringify(set)).toEqual({});
		const forward = (set.created as { ok: { id: string } }).ok.id;
		destroy.push(forward);
		expect(await draftIds()).toEqual([forward]);
		const [[, stored]] = await responses([
			["Email/get", { accountId, ids: [forward], properties: ["attachments"] }, "g"],
		]);
		const [copy] = (stored.list as { attachments: { blobId: string; name: string }[] }[])[0].attachments;
		expect(copy.name).toBe("report.txt");
		const download = await client.get(
			`/jmap/download/${accountId}/${encodeURIComponent(copy.blobId)}/report.txt?type=text/plain`,
			{ headers },
		);
		expect(await download.text()).toContain(content);

		// Replaced in one call: the version before stays when the new one is refused.
		const [[, replaced]] = await responses([
			["Email/set", { accountId, create: { missing: create.missing }, destroy: [forward] }, "c"],
		]);
		expect(replaced.destroyed).toEqual([]);
		expect(replaced.notDestroyed).toMatchObject({ [forward]: { type: "forbidden" } });
		expect(await draftIds()).toEqual([forward]);

		const patch = { subject: "Changed", "keywords/$flagged": true };
		const [[, updated], [, after]] = await responses([
			["Email/set", { accountId, update: { [id]: patch } }, "u"],
			["Email/get", { accountId, ids: [id], properties: ["subject", "keywords"] }, "g"],
		]);
		expect(updated.notUpdated).toMatchObject({ [id]: { type: "invalidProperties", properties: ["subject"] } });
		const [email] = after.list as { subject: string; keywords: Record<string, boolean> }[];
		expect([email.subject, email.keywords.$flagged ?? false]).toEqual([subject, false]);
	} finally {
		await responses([["Email/set", { accountId, destroy }, "x"]]);
	}
});

test("a mail app creates a reply with header: fields, and one that contradicts its property is refused", async () => {
	const [[, listed]] = await responses([["Mailbox/get", { accountId, ids: null, properties: ["id", "role"] }, "m"]]);
	const drafts = (listed.list as { id: string; role: string | null }[]).find((box) => box.role === "drafts")!.id;
	const token = uniqueToken("header-forms");
	const { id } = await deliverInbound(admin, {
		from: `"Maya" <maya@outside.test>`,
		to: SUPPORT_ADDRESS,
		subject: token,
	});
	const destroy = [id];
	try {
		const properties = ["subject", "messageId", "inReplyTo", "references", "threadId"];
		type Email = Record<"messageId" | "inReplyTo" | "references", string[]> & { subject: string; threadId: string };
		const read = async (emailId: string) => {
			const [[, got]] = await responses([["Email/get", { accountId, ids: [emailId], properties }, "g"]]);
			return (got.list as Email[])[0];
		};
		const parent = await read(id);
		const [parentId] = parent.messageId;
		const reply = {
			mailboxIds: { [drafts]: true },
			from: [{ email: SUPPORT_ADDRESS }],
			to: [{ email: "maya@outside.test" }],
			textBody: [{ partId: "t", type: "text/plain" }],
			bodyValues: { t: { value: "Thanks" } },
			"header:Subject:asText": `Re: ${token}`,
			"header:In-Reply-To": ` <${parentId}>`,
			"header:References:asMessageIds": [parentId],
		};
		const create = { ok: reply, other: { ...reply, subject: "Something else" } };
		const [[, set]] = await responses([["Email/set", { accountId, create }, "c"]]);
		destroy.push(...Object.values(set.created as Record<string, { id: string }>).map((email) => email.id));
		expect(Object.keys(set.created as object), JSON.stringify(set)).toEqual(["ok"]);
		expect(set.notCreated).toMatchObject({
			other: { type: "invalidProperties", properties: ["subject", "header:Subject:asText"] },
		});
		expect(await read(destroy[1])).toMatchObject({
			subject: `Re: ${token}`,
			inReplyTo: [parentId],
			references: [parentId],
			threadId: parent.threadId,
		});
		const [[, query]] = await responses([
			["Email/query", { accountId, filter: { inMailbox: drafts, subject: token } }, "q"],
		]);
		expect(query.ids).toEqual([destroy[1]]);
	} finally {
		await responses([["Email/set", { accountId, destroy }, "x"]]);
	}
});

test("a capability outside the IETF JMAP namespace is still refused (upstream #155)", async () => {
	const response = await call([...CORE, "https://example.com/apis/foobar"], [["Core/echo", {}, "e"]]);
	expect(response.status()).toBe(400);
	expect(await response.json()).toMatchObject({ type: "urn:ietf:params:jmap:error:unknownCapability" });
});
