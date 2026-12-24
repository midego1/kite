import { readFileSync, writeFileSync } from "node:fs";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
// Renamed: called from a plain function, the `use` prefix would read as a React hook to the linter.
import { fakeProviderSettings, useFakeProvider as switchToFakeProvider } from "../../e2e/support/agent";
import { STORAGE_STATE, SUPPORT_ADDRESS } from "../../e2e/support/constants";
import { sql } from "../../e2e/support/drive";
import { startFakeModel } from "../../e2e/support/fake-model";
import { FAKE_SCENARIOS } from "../../e2e/support/fake-model-scenarios";
import type { FakeModel, FakeModelReply } from "../../e2e/support/fake-model-types";
import { apiContext, postInbound, waitForMessage } from "../../e2e/support/helpers";
import { futureAt, inviteAttachment } from "../../e2e/support/invites";
import { turnScreenerOff } from "../../e2e/support/screener";
import { readSuggestions, waitForFinishedJob } from "../../e2e/support/triage";
import { OPENED, THREAD, seedDemoDataWith } from "./demo-data";

// What the README screenshots and the tour add to the shared demo data: a fuller inbox with attachments, mail in
// the shared mailboxes, one message that fails its sender checks, model answers for the summary and Write with
// Kite, and two connected accounts. Every name, address and domain is invented; .test and .example are reserved
// for documentation.

const filler = (kilobytes: number) => Buffer.alloc(kilobytes * 1024, 37);

/** A newsletter that brings its own colours. */
const NEWSLETTER = {
	from: `"Fourth Coffee" <hello@fourthcoffee.test>`,
	subject: "Autumn roasts are here",
	html: `<table width="100%" cellpadding="0" cellspacing="0" style="background-color:#f6efe6"><tr><td align="center" style="padding:24px 12px">
<table width="560" cellpadding="0" cellspacing="0" style="background-color:#fffaf3;border-radius:12px">
<tr><td style="background-color:#3d2b1f;color:#f6e7d3;padding:28px 32px;font-family:Georgia,serif;font-size:26px;border-radius:12px 12px 0 0">Fourth Coffee <span style="color:#e3a15b">·</span> Autumn roasts</td></tr>
<tr><td style="padding:28px 32px;color:#4a3a2f;font-family:Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6">
<p style="margin:0 0 14px;color:#4a3a2f">Three new single origins just landed: a honey-processed Costa Rica, a bright Ethiopia Guji and our Harvest Blend with notes of baked apple and cocoa.</p>
<p style="margin:0 0 22px;color:#6b5a4c">Members get 15% off the first bag, roasted the day it ships.</p>
<a href="https://example.com/roasts" style="display:inline-block;background-color:#c2632a;color:#ffffff;padding:12px 22px;border-radius:999px;text-decoration:none;font-weight:bold">Shop the roasts</a>
</td></tr>
<tr><td style="padding:0 32px 26px;color:#9a8878;font-family:Helvetica,Arial,sans-serif;font-size:12px">Fourth Coffee Roasters · 12 Harbour Lane · You get this because you joined the tasting club.</td></tr>
</table></td></tr></table>`,
};

const EXTRA_MAIL = [
	{
		from: `"Grace Kim" <grace@woodgrove.test>`,
		subject: "Quick question about API rate limits",
		html: `<p>Hi,</p><p>We are moving our ticket sync to your API next week. Is the limit per key or per account? We would batch about 4,000 requests an hour.</p><p>Thanks,<br>Grace</p>`,
	},
	NEWSLETTER,
	{
		from: `"Jonas Weber" <jonas@litware.test>`,
		subject: "Photos from the Lisbon offsite",
		html: `<p>Hi all,</p><p>A few favourites from the offsite are attached. The full album is in Drive under Offsite Lisbon.</p><p>Jonas</p>`,
		attachments: [
			{ filename: "tram-28.jpg", contentType: "image/jpeg", content: filler(180) },
			{ filename: "team-dinner.jpg", contentType: "image/jpeg", content: filler(220) },
		],
	},
	{
		from: `"Mia Lindqvist" <mia@tailspin.test>`,
		subject: "Signed pilot agreement",
		html: `<p>Hello,</p><p>Attached is the countersigned pilot agreement. We start on the 1st; I will send the onboarding contacts tomorrow.</p><p>Kind regards,<br>Mia Lindqvist<br>Tailspin Logistics</p>`,
		attachments: [{ filename: "tailspin-pilot-agreement.pdf", contentType: "application/pdf", content: filler(96) }],
	},
];

/** Mail in the shared mailboxes, so every mailbox in the menu has something in it. */
const SHARED_MAIL = [
	{
		to: "hello@example.com",
		from: `"Olivia Grant" <olivia@proseware.test>`,
		subject: "Is there a plan for small teams?",
		html: `<p>Hi,</p><p>We are five people and would like one shared address for new enquiries. How would you set that up?</p><p>Olivia</p>`,
	},
	{
		to: "hello@example.com",
		from: `"Marco Bianchi" <marco@lamna.test>`,
		subject: "Partnership idea for spring",
		html: `<p>Hello,</p><p>We run a newsletter for independent clinics and would love to feature you in the spring edition.</p><p>Marco</p>`,
	},
	{
		to: "team@example.com",
		from: `"Priya Raman" <priya@acme.test>`,
		subject: "Standup notes and who is on call",
		html: `<p>Short version: Tom is on call this week, the maintenance window is Saturday, and the beta invites go out Monday.</p>`,
	},
];

/** Fails every sender check and shows another address than its link opens, so the reader has something to warn about. */
export const WARNING_MAIL = {
	from: `"Contoso Payroll" <payroll@contoso-hr.test>`,
	subject: "Confirm your bank details before Friday",
	html: `<p>Hello,</p><p>We are updating our payroll records. To receive this month's salary on time, please confirm your bank details before Friday.</p><p><a href="https://contoso-hr-verify.example/login">https://contoso.test/payroll</a></p><p>Contoso Payroll</p>`,
	headers: {
		"Authentication-Results":
			"mx.cloudflare.net; spf=fail smtp.mailfrom=bounce@contoso-hr.test; dkim=fail header.d=contoso-hr.test; dmarc=fail header.from=contoso-hr.test policy.dmarc=none",
	},
};

/** The conversations that show as unread. All other mail is read, so the counts are the same on every server. */
const UNREAD_SUBJECTS = [
	THREAD[0]!.subject,
	THREAD[1]!.subject,
	WARNING_MAIL.subject,
	"Signed pilot agreement",
	"Standup notes and who is on call",
	"Is there a plan for small teams?",
	"Quick question about API rate limits",
	OPENED.subject,
	"Offsite agenda and travel details",
	"Quarterly support metrics",
	"Invoice address update",
];

/** Without a choice a mailbox's colour comes from its id, which is another one on every new server. */
const MAILBOX_COLORS: Record<string, string> = { support: "blue", billing: "pink", hello: "teal", team: "orange" };

/**
 * What the shots and the tour take as now: lunchtime today, in the one hour no demo event covers, so the calendar's
 * now line crosses no title. Their browser clock stands still there, in UTC.
 */
export const DEMO_NOW = new Date(new Date().setUTCHours(12, 36, 0, 0));

/** When each message arrived: days before today and the UTC time, newest first, which is the order of the list. */
const ARRIVED: [subjectOrMessageId: string, daysAgo: number, time: string][] = [
	[THREAD[2]!.messageId, 0, "12:14"],
	[WARNING_MAIL.subject, 0, "11:52"],
	["Signed pilot agreement", 0, "11:03"],
	[THREAD[1]!.messageId, 0, "09:41"],
	[NEWSLETTER.subject, 0, "09:15"],
	["Photos from the Lisbon offsite", 0, "08:07"],
	["Standup notes and who is on call", 1, "17:36"],
	[THREAD[0]!.messageId, 1, "16:05"],
	["Is there a plan for small teams?", 1, "15:12"],
	["Partnership idea for spring", 1, "11:48"],
	["Quick question about API rate limits", 1, "09:21"],
	["Design review notes for the new onboarding flow", 2, "16:44"],
	["Offsite agenda and travel details", 2, "10:05"],
	["Scheduled maintenance this Saturday", 3, "14:30"],
	["Quarterly support metrics", 3, "09:55"],
	["Your order #4821 has shipped", 4, "18:20"],
	["Your October invoice is ready", 5, "08:02"],
];

/**
 * Delivery stamps mail with the moment it arrives, which would date the whole demo inbox to one minute. This spreads
 * it over the last days in the local database, and moves the e2e seed's own mail a week back, below it. Safe to run
 * again on a server that is already seeded.
 */
function spreadArrivalTimes(): void {
	const day = 86_400;
	const now = Math.floor(DEMO_NOW.getTime() / 1000);
	const midnight = now - (now % day);
	const updates = ARRIVED.map(([key, daysAgo, time]) => {
		const [hours, minutes] = time.split(":").map(Number);
		const at = midnight - daysAgo * day + hours! * 3600 + minutes! * 60;
		const column = key.startsWith("<") ? "provider_message_id" : "subject";
		return `UPDATE messages SET created_at = ${at} WHERE ${column} = '${key}'`;
	});
	sql([`UPDATE messages SET created_at = created_at - ${7 * day} WHERE created_at > ${now - 6 * day}`, ...updates].join("; "));
}

/** When each Drive folder and file was last changed, in days before today and the UTC time. */
const DRIVE_CHANGED: [name: string, daysAgo: number, time: string][] = [
	["Brand assets", 19, "14:10"],
	["Contracts", 33, "09:24"],
	["Offsite Lisbon", 6, "17:02"],
	["Receipts 2026", 12, "11:37"],
	["Launch plan.pdf", 0, "10:18"],
	["Onboarding flow review.pdf", 2, "15:46"],
	["Offsite agenda.docx", 5, "09:12"],
	["Product walkthrough.mp4", 9, "16:30"],
	["Quarterly support metrics.xlsx", 3, "10:41"],
	["Team photo.jpg", 26, "13:05"],
	["Welcome email draft.txt", 1, "11:20"],
];

/** The uploads all happen at seeding time, which would give every Drive row the same date. Safe to run again. */
function spreadDriveDates(): void {
	const day = 86_400;
	const now = Math.floor(DEMO_NOW.getTime() / 1000);
	const midnight = now - (now % day);
	const updates = DRIVE_CHANGED.map(([name, daysAgo, time]) => {
		const [hours, minutes] = time.split(":").map(Number);
		const at = midnight - daysAgo * day + hours! * 3600 + minutes! * 60;
		return `UPDATE drive_items SET created_at = ${at}, updated_at = ${at} WHERE name = '${name}'`;
	});
	sql(updates.join("; "));
}

const plain = (html: string) =>
	html
		.replace(/<[^>]*>/g, " ")
		.replace(/\s+/g, " ")
		.trim();

const SUPPORT_TO = `"Support" <${SUPPORT_ADDRESS}>`;

async function deliver(api: APIRequestContext, mail: Parameters<typeof postInbound>[1]): Promise<void> {
	await postInbound(api, { text: plain(mail.html ?? ""), ...mail });
	await waitForMessage(api, mail.subject);
}

/** The shared demo data plus the extra mail above, delivered so that the conversation leads the list. */
export async function seedHeroData(): Promise<void> {
	await seedDemoDataWith(async (api) => {
		await turnScreenerOff(api);
		for (const mail of SHARED_MAIL) await deliver(api, mail);
		for (const mail of [...EXTRA_MAIL, WARNING_MAIL]) await deliver(api, { ...mail, to: SUPPORT_TO });
	});
	spreadArrivalTimes();
	spreadDriveDates();
	await chooseMailboxColors();
}

/** Kept in the browser storage every capture starts from, because the test login does not load the account's layout. */
async function chooseMailboxColors(): Promise<void> {
	const api = await apiContext(STORAGE_STATE);
	const { mailboxes } = (await (await api.get("/api/mailboxes")).json()) as {
		mailboxes: { id: string; localPart: string }[];
	};
	await api.dispose();
	const colors = Object.fromEntries(
		mailboxes.flatMap(({ id, localPart }) => (MAILBOX_COLORS[localPart] ? [[id, MAILBOX_COLORS[localPart]]] : [])),
	);
	expect(Object.keys(colors)).toHaveLength(Object.keys(MAILBOX_COLORS).length);
	const state = JSON.parse(readFileSync(STORAGE_STATE, "utf8")) as {
		origins: { localStorage: { name: string; value: string }[] }[];
	};
	const name = "kite-label-colors";
	for (const origin of state.origins)
		origin.localStorage = [
			...origin.localStorage.filter((entry) => entry.name !== name),
			{ name, value: JSON.stringify({ mailboxes: colors }) },
		];
	writeFileSync(STORAGE_STATE, JSON.stringify(state));
}

/** Dates the notes on a conversation to just before `DEMO_NOW`, after the mail they are about. */
export function dateNotes(): void {
	const at = Math.floor(DEMO_NOW.getTime() / 1000) - 8 * 60;
	sql(`UPDATE conversation_notes SET created_at = ${at}, updated_at = ${at}`);
}

/**
 * Every shot and every recording starts from the same state: the Inbox full, the same mail
 * unread, no stored summary, no draft and no upload from an earlier run. Opening, archiving, trashing and replying
 * during a run would otherwise carry over to the next one.
 */
export async function resetDemoState(): Promise<void> {
	const api = await apiContext(STORAGE_STATE);
	const list = async (status: string) => {
		const listed = await api.get(`/api/messages?${new URLSearchParams({ status, limit: "100" })}`);
		expect(listed.ok(), await listed.text()).toBe(true);
		return ((await listed.json()) as { messages: { id: string; subject: string }[] }).messages;
	};
	const bulk = async (messages: { id: string }[], action: string) => {
		if (!messages.length) return;
		const messageIds = messages.map(({ id }) => id);
		const done = await api.post("/api/messages/bulk", { data: { messageIds, action } });
		expect(done.ok(), await done.text()).toBe(true);
	};
	for (const draft of await list("draft")) await api.delete(`/api/drafts/${draft.id}`);
	await bulk(await list("archived"), "inbox");
	await bulk(await list("trash"), "inbox");
	// A summary is kept with its conversation until one of its messages goes to Trash.
	const conversation = (await list("received")).filter(({ subject }) => subject.includes(THREAD[0]!.subject));
	await bulk(conversation, "trash");
	await bulk(conversation, "inbox");
	const inbox = await list("received");
	const unread = inbox.filter(({ subject }) => UNREAD_SUBJECTS.includes(subject));
	await bulk(unread, "unread");
	await bulk(
		inbox.filter((message) => !unread.includes(message)),
		"read",
	);
	const extra = (await list("received")).filter(({ subject }) => FOR_YOU_MAIL.some((mail) => mail.subject === subject));
	for (const action of ["trash", "delete"]) await bulk(extra, action);
	if (extra.length) await setSupportAutonomy(api, "off");
	const drive = (await (await api.get("/api/drive/items")).json()) as { items: { id: string; name: string }[] };
	const uploads = drive.items.filter(({ name }) => name === DRIVE_UPLOAD).map(({ id }) => id);
	for (const action of ["trash", "delete"])
		if (uploads.length) await api.post("/api/drive/items/bulk", { data: { action, ids: uploads } });
	await api.dispose();
}

const FOR_YOU_REPLY = "Can we move the kickoff to Wednesday?";
/**
 * Mail for the For you clip, one per kind of suggestion; resetDemoState takes it away again. Short, because each has to
 * fit in its preview without scrolling.
 */
const FOR_YOU_MAIL = [
	{
		from: `"Wingtip Security" <no-reply@wingtip-verify.test>`,
		subject: "Verify your Wingtip account",
		html: `<p>Your account closes today.</p><p><a href="https://wingtip-verify.example/login">https://wingtip.test/login</a></p>`,
	},
	{
		from: `"Tom Okafor" <tom@adventure-works.test>`,
		subject: "Invitation: Offsite planning",
		html: `<p>An hour to settle the agenda and the workshop. Please confirm.</p><p>Tom</p>`,
	},
	{
		from: `"Ingrid Halvorsen" <ingrid@fabrikam.test>`,
		subject: FOR_YOU_REPLY,
		html: `<p>Could we move the kickoff to Wednesday at 10:00?</p><p>Ingrid</p>`,
	},
];
const FOR_YOU_DRAFT = "Hi Ingrid,\n\nWednesday at 10:00 works for us. See you then!\n\nDemo";

let demoModel: FakeModel | undefined;

const triageAnswer = (needsReply: boolean): FakeModelReply => ({
	content: JSON.stringify({
		category: needsReply ? "needs_reply" : "fyi",
		needsReply,
		urgency: needsReply ? "low" : "none",
		summary: needsReply ? "Ingrid asks to move the kickoff to Wednesday at 10:00." : "No action needed.",
		tasks: [],
		suspicious: { flagged: false, reasons: [] },
	}),
});

/**
 * Turns automatic reading on for the support mailbox and delivers one message per kind of suggestion, so the For you
 * page holds what the app itself found (call `startDemoModel` first): a warning and an invitation it works out alone,
 * and a reply the model wrote.
 */
export async function seedForYou(): Promise<void> {
	const api = await apiContext(STORAGE_STATE);
	const mailboxId = await setSupportAutonomy(api, "suggest");
	for (const mail of FOR_YOU_MAIL) {
		const invite = mail.subject.startsWith("Invitation")
			? [
					inviteAttachment({
						uid: `offsite-${Date.now()}@adventure-works.test`,
						start: futureAt(6, 10),
						summary: "Offsite planning",
						organizer: "tom@adventure-works.test",
					}),
				]
			: undefined;
		const domain = /@([^>]+)>/.exec(mail.from)![1]!;
		const result = mail.subject.startsWith("Verify") ? "fail" : "pass";
		// Reading the message, then writing the reply.
		if (mail.subject === FOR_YOU_REPLY) demoModel?.enqueueScenario("kite-demo-reply", "kite-demo-reply");
		await postInbound(api, {
			...mail,
			to: SUPPORT_TO,
			text: plain(mail.html),
			attachments: invite,
			headers: {
				"Authentication-Results": `mx.cloudflare.net; spf=${result} smtp.mailfrom=${domain}; dkim=${result} header.d=${domain}; dmarc=${result} header.from=${domain} policy.dmarc=none`,
			},
		});
		const { id } = await waitForMessage(api, mail.subject, { status: "received" });
		expect((await waitForFinishedJob(api, mailboxId, id, "triage")).status).toBe("completed");
	}
	await expect.poll(async () => (await readSuggestions(api, { status: "open" })).total).toBeGreaterThanOrEqual(3);
	await api.dispose();
	// As if they came in over the morning, instead of all in this minute. The warning is the newest: its preview is the
	// tallest and needs the room below the first row. Read, so the Inbox counts stay what every other film shows.
	const midnight = Math.floor(DEMO_NOW.getTime() / 86_400_000) * 86_400;
	const updates = FOR_YOU_MAIL.map(({ subject }, index) => {
		const at = midnight + 11 * 3600 + 36 * 60 - index * 37 * 60;
		return [
			`UPDATE messages SET created_at = ${at}, read = 1 WHERE subject = '${subject}'`,
			`UPDATE agent_suggestions SET created_at = ${at} WHERE message_id IN (SELECT id FROM messages WHERE subject = '${subject}')`,
		];
	});
	sql(updates.flat().join("; "));
}

async function setSupportAutonomy(api: APIRequestContext, autonomy: "off" | "suggest"): Promise<string> {
	const { mailboxes } = (await (await api.get("/api/mailboxes")).json()) as {
		mailboxes: { id: string; localPart: string }[];
	};
	const { id } = mailboxes.find(({ localPart }) => localPart === "support")!;
	const response = await api.put("/api/agent/settings", { data: { mailboxId: id, autonomy } });
	expect(response.ok(), await response.text()).toBe(true);
	return id;
}

/** The file the tour uploads to Drive. */
export const DRIVE_UPLOAD = "Brand film final.mp4";

/** The reply Write with Kite writes to Sofia; typed into the panel as the request. */
export const WRITE_REQUEST = "Thank Sofia, and ask for a short FAQ for beta users.";
const WRITE_ANSWER =
	"Hi Sofia,\n\nThanks for pulling this together, the plan looks great and the tour is a nice touch.\n\nOne small ask: could we add a short FAQ for the beta users before Monday?\n\nBest,\nDemo";

const SUMMARY = {
	language: "en",
	overview:
		"Sofia shared the launch plan for the new inbox: the beta opens to 200 accounts on Monday and the waitlist follows a week later. Daniel's command palette tour is now in.",
	points: [
		{ label: "Dates", text: "Beta opens Monday; the waitlist a week later." },
		{ label: "Next steps", text: "Review the updated plan and the rollout checklist before Monday." },
	],
};

/**
 * Starts the loopback fake model with the tour's own answers and makes it the install's provider, so the
 * summary and Write with Kite run through the real app. Returns a function that restores the previous provider.
 */
export async function startDemoModel(): Promise<() => Promise<void>> {
	FAKE_SCENARIOS["kite-demo"] = {
		triage: () => triageAnswer(false),
		compose: () => ({ content: WRITE_ANSWER }),
		summary: () => ({ content: JSON.stringify(SUMMARY) }),
	};
	FAKE_SCENARIOS["kite-demo-reply"] = { triage: () => triageAnswer(true), draft: () => ({ content: FOR_YOU_DRAFT }) };
	const fake = await startFakeModel();
	demoModel = fake;
	fake.setDefaultScenario("kite-demo");
	const api = await apiContext(STORAGE_STATE);
	const restore = await switchToFakeProvider(api, fake);
	// The summary names the model that wrote it, so the stand-in gets a neutral name.
	const named = await api.put("/api/admin/agent", {
		data: { ...fakeProviderSettings(fake), model: "demo-model", rates: { "demo-model": { input: 0.05, output: 0.3 } } },
	});
	expect(named.ok(), await named.text()).toBe(true);
	// Automatic reading stays off, so the only model requests are the ones the tour makes.
	const { mailboxes } = (await (await api.get("/api/mailboxes")).json()) as { mailboxes: { id: string }[] };
	for (const { id } of mailboxes) {
		const response = await api.put("/api/agent/settings", { data: { mailboxId: id, autonomy: "off" } });
		expect(response.ok(), await response.text()).toBe(true);
	}
	return async () => {
		await restore();
		await api.dispose();
		await fake.close();
	};
}

const HOUR = 3_600_000;

function connectedAccount(id: string, preset: "gmail" | "icloud", label: string, address: string, mailboxId: string) {
	const presetLabel = preset === "gmail" ? "Gmail" : "iCloud Mail";
	const host = preset === "gmail" ? "imap.gmail.com" : "imap.mail.me.com";
	const smtp = preset === "gmail" ? "smtp.gmail.com" : "smtp.mail.me.com";
	const now = DEMO_NOW.getTime();
	return {
		id,
		label,
		address,
		displayName: "Demo User",
		preset,
		presetLabel,
		mailboxId,
		imap: { host, port: 993, security: "tls" },
		smtp: { host: smtp, port: 587, security: "starttls" },
		username: address,
		authKind: "password",
		status: "active",
		statusReason: null,
		lastError: null,
		hasPassword: true,
		sync: {
			enabled: true,
			intervalMinutes: 5,
			lastSuccessAt: new Date(now - 2 * 60_000).toISOString(),
			nextSyncAt: new Date(now + 3 * 60_000).toISOString(),
			failures: 0,
			problem: null,
			running: false,
		},
		sending: { enabled: true, appendSent: preset !== "gmail", providerSavesSent: preset === "gmail", verified: true, block: null },
		identities: [],
		authRecheck: null,
		createdAt: new Date(now - 30 * 24 * HOUR).toISOString(),
		updatedAt: new Date(now - HOUR).toISOString(),
	};
}

/** Settings → Connected accounts lists a Gmail and an iCloud account; the presets and the rest are the app's own. */
export async function mockConnectedAccounts(page: Page): Promise<void> {
	await page.route("**/api/external-accounts", async (route) => {
		if (route.request().method() !== "GET") return route.continue();
		const response = await route.fetch();
		const body = (await response.json()) as Record<string, unknown>;
		const api = await apiContext(STORAGE_STATE);
		const { mailboxes } = (await (await api.get("/api/mailboxes")).json()) as { mailboxes: { id: string }[] };
		await api.dispose();
		const mailboxId = mailboxes[0]!.id;
		await route.fulfill({
			response,
			json: {
				...body,
				refusal: null,
				accounts: [
					connectedAccount("demo-gmail", "gmail", "Personal", "demo.user@gmail.example", mailboxId),
					connectedAccount("demo-icloud", "icloud", "Family", "demo.user@icloud.example", mailboxId),
				],
			},
		});
	});
}
