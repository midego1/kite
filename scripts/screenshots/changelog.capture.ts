import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import sharp from "sharp";
import { ADMIN, DOMAIN, FAKE_MICROSOFT_OAUTH_PORT, STORAGE_STATE, SUPPORT_ADDRESS } from "../../e2e/support/constants";
import { useFakeProvider as connectFakeProvider } from "../../e2e/support/agent";
import { createFolder, createLink, uploadFile } from "../../e2e/support/drive";
import { startFakeModel } from "../../e2e/support/fake-model";
import type { FakeModel } from "../../e2e/support/fake-model-types";
import {
	apiContext,
	confirmIdentity,
	deliverInbound,
	postInbound,
	waitForMessage,
	waitForStartupScreen,
} from "../../e2e/support/helpers";
import { cloudflareZone, fakeCloudflareDomains, zoneList } from "../../e2e/support/cloudflare-domains";
import { widenGlassRail } from "../../e2e/support/nav";
import { turnScreenerOff } from "../../e2e/support/screener";
import { chooseOption } from "../../e2e/support/select";
import { addVirtualAuthenticator } from "../../e2e/support/passkeys";
import {
	ATTACHMENTS_ZIP_FLAGGED_MAIL,
	ATTACHMENTS_ZIP_MAIL,
	RTL_ATTACHMENT_MAIL,
	RTL_MAIL,
	seedAttachmentsZipMail,
	seedDemoData,
	seedPagedMail,
	seedPaymentsDemo,
	seedRtlAttachmentMail,
	seedRtlMail,
	seedSenderAuthDemo,
	seedMailingListDemo,
	MAILING_LIST_MAIL,
	seedOneNoticeDemo,
	ONE_NOTICE_MAIL,
	OPENED,
	seedThaiMail,
	SENDER_AUTH_MAIL,
	THAI_MAIL,
	THAI_MAIL_TRANSLATED,
	THREAD,
} from "./demo-data";
import { mockBackupsDuringRestore, mockRestoreHealth, seedBackupDemo, seedFoundCopiesDemo } from "./backup-demo-data";
import { mockConnectedAccountAuthRecheck, mockForYou, mockForYouPreview } from "./demo-mocks";
import { sampleMessage, startFakeImap } from "../../tests/support/fake-imap.mjs";
import { startFakeGoogleOAuth } from "../../tests/support/fake-google-oauth.mjs";
import { startFakeMicrosoftOAuth } from "../../tests/support/fake-microsoft-oauth.mjs";
import { startFakeWebdav } from "../../tests/support/fake-webdav.mjs";

// Screenshots for the changelog (docs/releasing.md#screenshots-in-the-changelog), taken against the isolated,
// seeded e2e server, so only invented demo data appears. They land in public/changelog/<name>.webp, ready for a
// fragment's `![what it shows](/changelog/<name>.webp)`. Run them with `npm run changelog:screenshot`; a plain
// `npm run screenshots` skips them, so existing images are never rewritten by accident.
// Add a shot to SHOTS for a new change: `open` gets a page signed in as the demo admin and returns the element
// (a dialog, a panel) or the page to capture.
const RECORD = process.env.KITE_CHANGELOG_SHOTS === "1";
const OUT_DIR = path.join(process.cwd(), "public", "changelog");
/** The limits scripts/changelog-images.mjs enforces. */
const MAX_WIDTH = 1600;
const MAX_BYTES = 200 * 1024;

type Theme = "light" | "dark";
type Shot = {
	/** The file name without `.webp`: lowercase, dated, e.g. `2026-11-02-whats-new-images`. */
	name: string;
	theme?: Theme;
	viewport?: { width: number; height: number };
	/** The `data-style` to take the shot in; the default style without it. */
	style?: "lavender" | "classic";
	/** A touch screen, so controls for a coarse pointer are there. */
	phone?: boolean;
	open: (page: Page) => Promise<Locator | Page>;
};

/** Demo mail source for the import screenshot: a fake IMAP server on 127.0.0.1 with invented folders and sizes. */
let demoImap: Awaited<ReturnType<typeof startFakeImap>> | null = null;
let demoTwoWay: Awaited<ReturnType<typeof startFakeImap>> | null = null;
const demoFolder = (count: number, bytes: number, label: string) =>
	Array.from({ length: count }, (_, index) => ({ raw: sampleMessage(index + 1, { subject: `${label} ${index + 1}` }), size: bytes }));


/** A fake Gmail for the compact-labels shot: a fake IMAP server on 127.0.0.1 and an account connected to it. */
let demoGmail: Awaited<ReturnType<typeof startFakeImap>> | null = null;
const GMAIL_ADDRESS = "demo.gmail@example.test";
const GMAIL_MAIL = [
	["Priya Raman", "priya@acme.test", "Quarterly support metrics", "First-response time dropped to 42 minutes."],
	["Wingtip Toys", "orders@wingtip.test", "Your order #4821 has shipped", "Your order should arrive on Thursday."],
	["Tom Okafor", "tom@adventure-works.test", "Offsite agenda and travel details", "The offsite is on 14-15 November."],
] as const;

/** A fake Microsoft token endpoint (EXTERNAL_OAUTH_TEST_ORIGIN) that accepts the demo registration, once. */
let demoMicrosoft: Awaited<ReturnType<typeof startFakeMicrosoftOAuth>> | null = null;

/** Saves an invented Entra registration in Admin → General, checked against the fake, unless one is saved. */
async function saveDemoMicrosoftClient(): Promise<void> {
	const api = await apiContext(STORAGE_STATE);
	const status = (await (await api.get("/api/admin/external-accounts/microsoft")).json()) as { source: string | null };
	if (status.source) return;
	demoMicrosoft ??= await startFakeMicrosoftOAuth({
		port: FAKE_MICROSOFT_OAUTH_PORT,
		clientId: "6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5",
	});
	const response = await api.put("/api/admin/external-accounts/microsoft", {
		data: { clientId: demoMicrosoft.clientId, clientSecret: demoMicrosoft.clientSecret, tenant: "common" },
	});
	expect(response.ok(), await response.text()).toBe(true);
}

/** A fake Google token endpoint on the same test origin (under /google), for the demo OAuth client's check. */
let demoGoogle: Awaited<ReturnType<typeof startFakeGoogleOAuth>> | null = null;

/** Saves an invented Google OAuth client in Admin → General, checked against the fake, unless one is saved. */
async function saveDemoGoogleClient(): Promise<void> {
	const api = await apiContext(STORAGE_STATE);
	const status = (await (await api.get("/api/admin/external-accounts/google")).json()) as { source: string | null };
	if (status.source) return;
	// The Microsoft fake holds the same port; its registration is saved already, so it is not needed any more.
	await demoMicrosoft?.close();
	demoMicrosoft = null;
	demoGoogle ??= await startFakeGoogleOAuth({
		port: FAKE_MICROSOFT_OAUTH_PORT,
		clientId: "804215379961-k1t3d3m0cl13nt0000000000000000.apps.googleusercontent.com",
	});
	const response = await api.put("/api/admin/external-accounts/google", {
		data: { clientId: demoGoogle.clientId, clientSecret: demoGoogle.clientSecret, hostedDomain: "" },
	});
	expect(response.ok(), await response.text()).toBe(true);
}

/** The e2e server has no APP_URL; show the redirect URI a real install registers. */
async function showPublicRedirectUri(page: Page, provider: "microsoft" | "google"): Promise<void> {
	await page.route(`**/api/admin/external-accounts/${provider}`, async (route) => {
		if (route.request().method() !== "GET") return route.continue();
		const response = await route.fetch();
		const status = (await response.json()) as Record<string, unknown>;
		await route.fulfill({
			response,
			json: {
				...status,
				redirectUri: "https://mail.example.com/api/external-accounts/oauth/callback",
				appUrlSet: true,
			},
		});
	});
}

/** The demo admin's All mailboxes view with mail through a connected account; once, so a kept server is not doubled. */
async function seedCompactLabelsDemo(): Promise<void> {
	const api = await apiContext(STORAGE_STATE);
	await turnScreenerOff(api);
	const { mailboxes } = (await (await api.get("/api/mailboxes")).json()) as {
		mailboxes: { id: string; localPart: string; hostname: string; permission?: string }[];
	};
	const home = mailboxes.find((box) => box.localPart === "support") ?? mailboxes[0]!;
	const connected = (await (await api.get("/api/external-accounts")).json()) as { accounts: { address: string }[] };
	if (!connected.accounts.some((account) => account.address === GMAIL_ADDRESS)) {
		demoGmail = await startFakeImap({ authPlain: true, users: { [GMAIL_ADDRESS]: "app-password" }, folders: { INBOX: [] } });
		const response = await api.post("/api/external-accounts", {
			data: {
				address: GMAIL_ADDRESS,
				label: "Gmail",
				preset: "other",
				mailboxId: home.id,
				imap: { host: "127.0.0.1", port: demoGmail.port, security: "starttls" },
				password: "app-password",
				kitePassword: ADMIN.password,
			},
		});
		expect(response.status(), await response.text()).toBe(201);
		const { account } = (await response.json()) as { account: { id: string } };
		GMAIL_MAIL.forEach(([name, from, subject, body], index) =>
			demoGmail!.addMessage(
				"INBOX",
				[
					`From: ${name} <${from}>`,
					`To: ${GMAIL_ADDRESS}`,
					`Subject: ${subject}`,
					`Message-ID: <demo-label-${index}@gmail.example.test>`,
					`Date: Tue, 3 Nov 2026 0${8 + index}:15:00 +0000`,
					"Content-Type: text/plain; charset=utf-8",
					"",
					body,
					"",
				].join("\r\n"),
			),
		);
		await expect
			.poll(async () => (await api.post(`/api/external-accounts/${account.id}/sync`)).status(), { timeout: 120_000, intervals: [5_000] })
			.toBe(202);
		await waitForMessage(api, GMAIL_MAIL[2][2]);
	}
	for (const [localPart, from, name, subject] of [
		["hello", "sofia@northwind.test", "Sofia Marchetti", "Partnership question from the studio"],
		["team", "daniel@northwind.test", "Daniel Osei", "Sprint review notes for Friday"],
	] as const) {
		const box = mailboxes.find((item) => item.localPart === localPart);
		if (!box) continue;
		const probe = await api.get(`/api/messages?${new URLSearchParams({ q: subject, limit: "1" })}`);
		const { messages } = (await probe.json()) as { messages: unknown[] };
		if (messages.length > 0) continue;
		await postInbound(api, { from: `"${name}" <${from}>`, to: `${localPart}@${box.hostname}`, subject, text: subject });
		await waitForMessage(api, subject);
	}
	await api.dispose();
}

/** A fake Nextcloud on 127.0.0.1 with invented files, for the linked-folder shots. */
let demoWebdav: Awaited<ReturnType<typeof startFakeWebdav>> | null = null;
const WEBDAV_LABEL = "Nextcloud";

/** Links the demo admin's Drive to the fake WebDAV server (again, since its port changes) and returns the folder id. */
async function seedLinkedFolderDemo(): Promise<string> {
	demoWebdav ??= await startFakeWebdav({
		username: "demo",
		files: {
			"/Projects": null,
			"/Photos": null,
			"/Invoices": null,
			"/Budget 2026.xlsx": Buffer.alloc(48_213, 1),
			"/Meeting notes.md": "# Offsite\n\nAgenda and travel details.",
			"/Brand guidelines.pdf": Buffer.alloc(2_418_000, 2),
			"/Team photo.jpg": Buffer.alloc(812_000, 3),
		},
	});
	const api = await apiContext(STORAGE_STATE);
	const { mounts } = (await (await api.get("/api/drive/mounts")).json()) as { mounts: { id: string; label: string }[] };
	for (const mount of mounts.filter((item) => item.label === WEBDAV_LABEL))
		await api.delete(`/api/drive/mounts/${mount.id}`);
	const response = await api.post("/api/drive/mounts", {
		data: { label: WEBDAV_LABEL, url: demoWebdav.url, username: demoWebdav.username, password: demoWebdav.password },
	});
	expect(response.status(), await response.text()).toBe(201);
	const { mount } = (await response.json()) as { mount: { id: string } };
	await api.dispose();
	return mount.id;
}

/** Three invented senders, reported as spam once, for the easier-selection shot's bulk toolbar. */
const SPAM_SELECTION_MAIL = [
	["Prize Center", "prize@sweepstakes-reward.test", "You've won! Claim your prize now"],
	["Account Alerts", "security@account-verify-centre.test", "Account verification needed"],
	["Crypto Bonus", "offers@crypto-bonus-deals.test", "Double your crypto in 24 hours"],
] as const;

async function seedSpamSelectionDemo(): Promise<void> {
	const api = await apiContext(STORAGE_STATE);
	await turnScreenerOff(api);
	// Each fixture is checked on its own: a run against a reused server that was interrupted after reporting
	// only some of them (or after delivering one but not yet reporting it) must still seed the rest, not skip
	// the whole set because the first one alone already exists, or redeliver one that is already there but not
	// yet reported.
	for (const [name, address, subject] of SPAM_SELECTION_MAIL) {
		const spamProbe = await api.get(`/api/messages?${new URLSearchParams({ q: subject, status: "spam", limit: "1" })}`);
		const { messages: inSpam } = (await spamProbe.json()) as { messages: unknown[] };
		if (inSpam.length > 0) continue;
		const anyProbe = await api.get(`/api/messages?${new URLSearchParams({ q: subject, limit: "1" })}`);
		const { messages: existing } = (await anyProbe.json()) as { messages: { id: string }[] };
		const id =
			existing[0]?.id ??
			(
				await deliverInbound(api, { from: `"${name}" <${address}>`, to: SUPPORT_ADDRESS, subject, text: subject })
			).id;
		const response = await api.post("/api/messages/bulk", { data: { messageIds: [id], action: "spam" } });
		expect(response.ok(), await response.text()).toBe(true);
	}
	await api.dispose();
}

/** A model for the shots that need the assistant: nothing it answers appears in them. */
let demoModel: { fake: FakeModel; restore: () => Promise<void> } | null = null;

async function ensureDemoModel() {
	if (!demoModel) {
		const api = await apiContext(STORAGE_STATE);
		const fake = await startFakeModel();
		demoModel = { fake, restore: await connectFakeProvider(api, fake) };
	}
}

/**
 * Write with Kite after an answer was cut off twice, with Details open on the budget. The mailbox-no-ai shot leaves
 * "No AI for this mailbox" on, so AI is turned back on for the admin's mailboxes first.
 */
async function openComposeCutOff(page: Page) {
	await ensureDemoModel();
	const api = await apiContext(STORAGE_STATE);
	const { mailboxes } = (await (await api.get("/api/mailboxes")).json()) as { mailboxes: { id: string }[] };
	for (const mailbox of mailboxes)
		await api.put("/api/agent/settings/ai", { data: { mailboxId: mailbox.id, aiDisabled: false } });
	await api.dispose();
	await page.goto("/inbox");
	await page.getByRole("button", { name: "Compose" }).click();
	await expect(page.getByLabel("Subject")).toBeEditable();
	await page.getByRole("button", { name: "Write with Kite" }).click();
	const panel = page.getByRole("dialog", { name: "Write with Kite" });
	await panel
		.getByLabel("What should this email say?")
		.fill("Write a follow up email that we still have not gotten any response. [[scenario:compose-cut-off]]");
	await panel.getByRole("button", { name: "Write" }).click();
	await expect(panel.getByRole("alert")).toContainText("cut off");
	await panel.getByText("Details").click();
	await expect(panel.locator('[data-ai-error="cut_off"]')).toContainText("Output cap");
	return panel;
}

/**
 * The composer with a recipient whose mail bounced before: the list answer is the invented demo address, so the
 * seeded server needs no returned mail.
 */
async function openBouncedRecipient(page: Page): Promise<Locator> {
	const listed = "old.address@northwind.example";
	await page.route("**/api/suppressions", (route) =>
		route.fulfill({
			json: {
				suppressions: [
					{
						id: "sup_demo",
						address: listed,
						reason: "bounce",
						detail: "5.1.1",
						reportCount: 1,
						createdAt: new Date().toISOString(),
						updatedAt: new Date().toISOString(),
					},
				],
			},
		}),
	);
	await page.goto("/inbox");
	await page.getByRole("button", { name: "Compose" }).click();
	const to = page.getByLabel("To", { exact: true });
	for (const address of ["maya.chen@northwind.example", listed]) {
		await to.fill(address);
		await to.press("Enter");
	}
	await expect(page.locator("[data-recipient-warning]")).toBeVisible();
	await page.getByLabel("Subject").fill("Quarterly numbers");
	return page.locator("[data-compose-sheet]");
}

async function openThaiMail(page: Page) {
	await ensureDemoModel();
	await seedThaiMail();
	await page.goto("/inbox");
	await page.getByRole("main").getByText(THAI_MAIL.subject, { exact: true }).first().click();
	await expect(page.getByTestId("translation-bar")).toContainText("This message is in Thai.");
}

async function openSenderAuthMail(page: Page) {
	await seedSenderAuthDemo();
	await page.goto("/inbox");
	await page.getByRole("main").getByText(SENDER_AUTH_MAIL.subject, { exact: true }).first().click();
	await expect(page.locator("[data-sender-auth-warning]")).toBeVisible();
}

async function openMailingListMail(page: Page) {
	await seedMailingListDemo();
	await page.goto("/inbox");
	await page.getByRole("main").getByText(MAILING_LIST_MAIL.subject, { exact: true }).first().click();
	await expect(page.getByRole("region", { name: "Mailing list" })).toBeVisible();
}

/** The Admin → Storage overview's leftover cleanup state with nothing tracked and the defaults. */
const NO_LEFTOVERS = {
	available: true,
	settings: { automatic: false, graceDays: 7 },
	lastRun: null,
	total: 0,
	due: 0,
	kept: {},
	byStore: {},
};

/** An MCP app's authorization request, as Claude Desktop would send it, for a client registered on the demo server. */
async function demoMcpAuthorization(name: string): Promise<{ query: URLSearchParams; verifier: string }> {
	const api = await apiContext();
	const registered = await api.post("/api/oauth/register", {
		headers: { Origin: "" },
		data: { client_name: name, redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] },
	});
	expect(registered.status(), await registered.text()).toBe(201);
	const { client_id } = (await registered.json()) as { client_id: string };
	await api.dispose();
	const verifier = randomBytes(32).toString("base64url");
	const query = new URLSearchParams({
		response_type: "code",
		client_id,
		redirect_uri: "https://claude.ai/api/mcp/auth_callback",
		code_challenge: createHash("sha256").update(verifier).digest("base64url"),
		code_challenge_method: "S256",
		state: randomBytes(8).toString("hex"),
	});
	return { query, verifier };
}

/** Connects a demo MCP app for the demo admin once, through the same consent and token routes the browser uses. */
async function connectDemoMcpApp(name: string): Promise<void> {
	const session = await apiContext(STORAGE_STATE);
	const { apps } = (await (await session.get("/api/oauth/grants")).json()) as { apps: { clientName: string }[] };
	if (apps.some((app) => app.clientName === name)) return session.dispose();
	const { mailboxes } = (await (await session.get("/api/mailboxes")).json()) as {
		mailboxes: { id: string; localPart: string }[];
	};
	const support = mailboxes.find((mailbox) => mailbox.localPart === "support") ?? mailboxes[0]!;
	const { query, verifier } = await demoMcpAuthorization(name);
	await confirmIdentity(session);
	const decided = await session.post("/api/oauth/authorize", {
		data: {
			params: Object.fromEntries(query),
			decision: "allow",
			scopes: ["mcp:read", "mcp:draft"],
			mailboxIds: [support.id],
		},
	});
	expect(decided.ok(), await decided.text()).toBe(true);
	const { redirectTo } = (await decided.json()) as { redirectTo: string };
	const exchanged = await session.post("/api/oauth/token", {
		headers: { Origin: "" },
		form: {
			grant_type: "authorization_code",
			code: new URL(redirectTo).searchParams.get("code")!,
			client_id: query.get("client_id")!,
			redirect_uri: query.get("redirect_uri")!,
			code_verifier: verifier,
		},
	});
	expect(exchanged.ok(), await exchanged.text()).toBe(true);
	await session.dispose();
}

/** A demo native app's registration and its authorization request for the app resource, with a private-use redirect. */
async function demoAppAuthorization(name: string): Promise<{ query: URLSearchParams; verifier: string }> {
	const api = await apiContext();
	const redirect = "net.midego.kite:/oauth";
	const registered = await api.post("/api/oauth/register", {
		headers: { Origin: "" },
		data: { client_name: name, redirect_uris: [redirect] },
	});
	expect(registered.status(), await registered.text()).toBe(201);
	const { client_id } = (await registered.json()) as { client_id: string };
	const metadata = (await (await api.get("/.well-known/oauth-protected-resource/app")).json()) as { resource: string };
	await api.dispose();
	const verifier = randomBytes(32).toString("base64url");
	const query = new URLSearchParams({
		response_type: "code",
		client_id,
		redirect_uri: redirect,
		code_challenge: createHash("sha256").update(verifier).digest("base64url"),
		code_challenge_method: "S256",
		state: randomBytes(8).toString("hex"),
		resource: metadata.resource,
	});
	return { query, verifier };
}

/** Signs a demo native app in for the demo admin once, through the same consent and token routes the app uses. */
async function connectDemoApp(name: string): Promise<void> {
	const session = await apiContext(STORAGE_STATE);
	const { apps } = (await (await session.get("/api/oauth/grants?kind=app")).json()) as {
		apps: { clientName: string }[];
	};
	if (apps.some((app) => app.clientName === name)) return session.dispose();
	const { query, verifier } = await demoAppAuthorization(name);
	await confirmIdentity(session);
	const decided = await session.post("/api/oauth/authorize", {
		data: { params: Object.fromEntries(query), decision: "allow", scopes: ["mail:read", "mail:organize", "mail:send"] },
	});
	expect(decided.ok(), await decided.text()).toBe(true);
	const { redirectTo } = (await decided.json()) as { redirectTo: string };
	const exchanged = await session.post("/api/oauth/token", {
		headers: { Origin: "" },
		form: {
			grant_type: "authorization_code",
			code: new URL(redirectTo).searchParams.get("code")!,
			client_id: query.get("client_id")!,
			redirect_uri: query.get("redirect_uri")!,
			code_verifier: verifier,
			resource: query.get("resource")!,
		},
	});
	expect(exchanged.ok(), await exchanged.text()).toBe(true);
	// One request with the token, so the list shows when it was last used.
	const { access_token } = (await exchanged.json()) as { access_token: string };
	const app = await apiContext();
	expect((await app.get("/jmap/session", { headers: { Authorization: `Bearer ${access_token}`, Origin: "" } })).ok()).toBe(
		true,
	);
	await app.dispose();
	await session.dispose();
}

/** Two demo notes on the launch-plan thread (added once), then that thread open in the reader. */
async function openConversationNotes(page: Page): Promise<Page> {
	const api = await apiContext(STORAGE_STATE);
	const found = await api.get(`/api/messages?${new URLSearchParams({ q: THREAD[0]!.subject, limit: "10" })}`);
	const { messages } = (await found.json()) as { messages: { id: string; subject: string | null }[] };
	const first = messages.find((message) => message.subject === THREAD[0]!.subject);
	expect(first, "the demo launch-plan thread").toBeDefined();
	const notesUrl = `/api/messages/${first!.id}/notes`;
	const { notes } = (await (await api.get(notesUrl)).json()) as { notes: { body: string }[] };
	// Each fixture is added only when it is missing, so a run that stopped halfway is completed, never doubled.
	for (const data of [
		{ body: "Legal signed off on the beta date. Reply to Sofia by Friday with the final list of 200 accounts." },
		{ body: "The waitlist numbers here are from the old plan; use Daniel's sheet from Tuesday.", aboutMessage: true },
	]) {
		if (!notes.some((note) => note.body === data.body))
			expect((await api.post(notesUrl, { data })).status()).toBe(201);
	}
	await api.dispose();
	await page.goto(`/inbox/${first!.id}`);
	await expect(page.getByRole("heading", { level: 1, name: THREAD[0]!.subject })).toBeVisible();
	const band = page.getByRole("region", { name: "Notes" });
	await expect(band.getByText("Legal signed off")).toBeVisible();
	await expect(band.getByText("The waitlist numbers here")).toBeVisible();
	return page;
}

/**
 * The sidebar of a short window while two database updates are being applied: the status and the apply request are
 * mocked (the second never answers, so the run stays on screen), in the Kite classic style the owner reported it in.
 */
async function openDatabaseUpdateSidebar(page: Page): Promise<Locator> {
	const names = ["0106_add_mcp_oauth_clients.sql", "0107_add_mcp_oauth_grants.sql"];
	await page.context().addInitScript(() => {
		localStorage.setItem("kite-style", "classic");
		localStorage.setItem("kite-column-width:sidebar", "260");
	});
	await page.route("**/api/migrations/pending", (route) => route.fulfill({ json: { pending: names.length, names } }));
	await page.route("**/api/admin/migrations", async (route) => {
		if (route.request().method() !== "POST") return route.fulfill({ json: { ready: false, pending: names, unknown: [] } });
		await new Promise(() => undefined);
	});
	await page.goto("/drafts");
	const nav = page.getByRole("navigation", { name: "Kite" });
	await nav.getByRole("button", { name: /^(Update now|Apply now)$/ }).click();
	await expect(nav.getByRole("button", { name: /^Updating/ })).toBeVisible();
	return nav;
}

/** Adds a demo passkey for the demo admin through the Security page, with Chromium's virtual authenticator. */
async function openPasskeySettings(page: Page): Promise<Locator> {
	await addVirtualAuthenticator(page);
	// The demo server runs without APP_URL; the admin-only note about it is not what the shot is about.
	await page.route("**/api/settings/passkeys", async (route) => {
		if (route.request().method() !== "GET") return route.continue();
		const response = await route.fetch();
		await route.fulfill({ response, json: { ...(await response.json()), appUrlWarning: null } });
	});
	await page.goto("/settings/security");
	const heading = page.getByRole("heading", { level: 2, name: "Passkeys" });
	await expect(heading).toBeVisible();
	const list = page.getByRole("list", { name: "Your passkeys" });
	// The button appears once the list has loaded, so a passkey from an earlier shot is seen and not added twice.
	await expect(page.getByRole("button", { name: "Add a passkey" })).toBeVisible();
	if ((await list.getByText("MacBook Pro").count()) === 0) {
		await page.getByRole("button", { name: "Add a passkey" }).click();
		const dialog = page.getByRole("dialog", { name: "Add a passkey" });
		await dialog.getByLabel("Name (optional)").fill("MacBook Pro");
		await dialog.getByRole("button", { name: "Continue" }).click();
		const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
		await confirm.getByLabel("Password").fill(ADMIN.password);
		await confirm.getByRole("button", { name: "Confirm" }).click();
		await expect(dialog).toBeHidden();
	}
	await expect(list.getByText("MacBook Pro").first()).toBeVisible();
	return heading.locator("xpath=../..");
}

/** The sign-in page as a signed-out visitor sees it, with the passkey button. */
/**
 * The "Confirm it's you" dialog a new API key asks for. The step-up check is mocked to always ask, so the shot does not
 * depend on an earlier proof of the demo session, and Cancel leaves no key behind.
 */
async function openStepUpDialog(page: Page): Promise<Locator> {
	await page.route("**/api/api-keys", async (route) => {
		if (route.request().method() !== "POST") return route.continue();
		await route.fulfill({
			status: 403,
			json: {
				error: "Confirm it is you to continue.",
				code: "STEP_UP_REQUIRED",
				stepUp: { methods: ["password", "passkey"], secondFactor: false },
			},
		});
	});
	await page.goto("/settings/api-keys");
	await page.getByRole("button", { name: "New API key" }).click();
	const form = page.getByRole("dialog");
	await form.getByLabel("Key name").fill("Backup script");
	await form.getByRole("group", { name: "Allowed mailboxes" }).getByRole("checkbox").first().check();
	await form.getByRole("button", { name: "Create API key" }).click();
	const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
	await expect(confirm.getByLabel("Password")).toBeVisible();
	return confirm;
}

async function openPasskeySignIn(page: Page): Promise<Page> {
	await page.context().clearCookies();
	await page.goto("/login");
	await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();
	return page;
}

/**
 * The calendar's Subscribe dialog right after a link was made. The feed API is mocked with an obviously invented
 * link, so no real token is ever in a picture. On a phone the dialog opens from the header's overflow menu.
 */
async function openCalendarSubscribe(page: Page): Promise<Locator> {
	const feed = { active: true, createdAt: "2026-11-13T09:00:00Z", lastUsedAt: null };
	await page.route("**/api/calendar/feed", (route) =>
		route.fulfill({
			json:
				route.request().method() === "POST"
					? { path: "/api/public/calendar/feed/kcf_ExampleLinkOnlyForThisPicture00.ics", feed }
					: { feed: { active: false, createdAt: null, lastUsedAt: null } },
		}),
	);
	await page.goto("/calendar");
	await expect(page.getByRole("button", { name: "New event" })).toBeVisible();
	const subscribe = page.getByRole("button", { name: "Subscribe from another calendar app" });
	if (await subscribe.isVisible()) await subscribe.click();
	else {
		await page.getByRole("button", { name: "Calendar options" }).click();
		await page.getByRole("menuitem", { name: "Subscribe…" }).click();
	}
	const dialog = page.getByRole("dialog", { name: "Subscribe from another calendar app" });
	await dialog.getByRole("button", { name: "Create subscription link" }).click();
	await expect(dialog.getByRole("textbox", { name: "Subscription link" })).toHaveValue(/kcf_Example/);
	return dialog;
}

/** A week of invented events for the calendar shot, around 14 April 2027. */
function demoCalendarWeek() {
	return (
		[
			["Planning", 12, "09:00", "10:30", "#7c3aed"],
			["Design review", 13, "11:00", "12:00", "#16a34a"],
			["Roadmap workshop", 14, "09:00", "11:00", "#2563eb"],
			["Lunch with the team", 14, "12:00", "13:00", "#ea580c"],
			["Interview", 14, "14:00", "15:00", "#dc2626"],
			["Release window", 15, "10:00", "12:30", "#d97706"],
			["Retrospective", 16, "15:00", "16:00", "#7c3aed"],
		] as const
	).map(([title, day, from, to, color]) => ({
		id: title,
		title,
		description: "",
		location: "",
		attendees: "[]",
		color,
		startsAt: `2027-04-${day}T${from}:00Z`,
		endsAt: `2027-04-${day}T${to}:00Z`,
		repeat: "none",
		repeatDays: "[]",
		repeatAnchorDay: null,
		repeatUntil: null,
		excludedOccurrences: "[]",
		timeZone: "UTC",
	}));
}

async function openClosedUnsaved(page: Page): Promise<Page> {
	await page.goto("/inbox?inbox=classic");
	await expect(page.getByTestId("reading-pane-empty")).toBeVisible({ timeout: 60_000 });
	await waitForStartupScreen(page);
	await page.route(/\/api\/drafts(\/[^/?]+)?$/, (route) =>
		["PATCH", "POST"].includes(route.request().method())
			? route.fulfill({ status: 503, json: { error: "Try later" } })
			: route.fallback(),
	);
	await page.keyboard.press("c");
	const composer = page.locator('[data-compose-sheet="popup"]');
	await composer.getByRole("textbox", { name: "Subject" }).fill("Quote for the spring order");
	await composer.getByRole("button", { name: "Close composer" }).click();
	await expect(page.getByRole("alert").filter({ hasText: "It is kept on this page only." })).toBeVisible();
	return page;
}

/** A draft that was also changed in another tab: the composer offers the choice between the two versions. */
async function openTwoVersions(page: Page): Promise<Page> {
	const api = await apiContext(STORAGE_STATE);
	const { mailboxes } = (await (await api.get("/api/mailboxes")).json()) as {
		mailboxes: { id: string; localPart: string }[];
	};
	const mailboxId = mailboxes.find(({ localPart }) => SUPPORT_ADDRESS.startsWith(`${localPart}@`))?.id;
	const draft = (html: string) => ({
		mailboxId,
		from: SUPPORT_ADDRESS,
		to: "noor@example.org",
		subject: "Quote for the spring order",
		html: `<p>${html}</p>`,
		text: html,
	});
	const created = await api.post("/api/drafts", { data: draft("Hi Noor, here is the quote.") });
	expect(created.ok(), await created.text()).toBe(true);
	const { id } = ((await created.json()) as { draft: { id: string } }).draft;
	await page.goto(`/drafts/${id}?inbox=classic`);
	const composer = page.locator("form[data-compose-sheet]");
	const body = composer.getByRole("textbox", { name: "Message body" });
	await expect(body).toContainText("here is the quote", { timeout: 60_000 });
	const changed = await api.patch(`/api/drafts/${id}`, { data: draft("Hi Noor, the quote follows on Monday.") });
	expect(changed.ok(), await changed.text()).toBe(true);
	await body.click();
	await page.keyboard.press("ControlOrMeta+End");
	await page.keyboard.type(" It is valid until the end of March.");
	await expect(composer.getByRole("button", { name: "Keep mine" })).toBeVisible();
	await api.dispose();
	return page;
}

/** Admin → Domains with invented domains on a faked Cloudflare account; nothing reaches Cloudflare. */
async function openCloudflareDomains(page: Page): Promise<Page> {
	await fakeCloudflareDomains(
		page,
		zoneList(
			cloudflareZone("bakery.example"),
			cloudflareZone("studio.example", "available", ["mail.studio.example"]),
			cloudflareZone("travel.example"),
			cloudflareZone("newshop.example", "pending"),
		),
	);
	await page.goto("/domains?inbox=classic");
	await expect(page.getByRole("button", { name: "Add bakery.example" })).toBeVisible();
	return page;
}

/** Admin → Domains with one domain that is switched off, shown as on an install with both set up on Cloudflare. */
async function openDomainSwitch(page: Page): Promise<Page> {
	const api = await apiContext(STORAGE_STATE);
	await api.post("/api/domains", { data: { hostname: "bakery.example", skipDns: true } });
	const { domains } = (await (await api.get("/api/domains")).json()) as { domains: { id: string; hostname: string }[] };
	const { id } = domains.find((domain) => domain.hostname === "bakery.example")!;
	await api.patch(`/api/domains/${id}`, { data: { enabled: false } });
	await api.dispose();
	await page.route(/\/api\/domains\?includeDns=true$/, async (route) => {
		const body = (await (await route.fetch()).json()) as { domains: Record<string, unknown>[] };
		const setUp = { dnsSkipped: false, routingEnabled: true, sendingEnabled: true };
		for (const domain of body.domains)
			Object.assign(domain, setUp, { sendingProvider: "cloudflare", receivingProvider: "cloudflare" });
		await route.fulfill({ json: body });
	});
	await page.goto("/domains?inbox=classic");
	const control = page.getByRole("switch", { name: "Send and receive mail for bakery.example" });
	await expect(control).not.toBeChecked();
	return page;
}

/** Admin → Mailboxes → New mailbox, filled in, with Use all domains left off as it starts. */
async function openNewMailbox(page: Page): Promise<Locator> {
	await page.goto("/mailboxes?inbox=classic");
	await page.getByRole("button", { name: "New mailbox" }).click();
	const dialog = page.getByRole("dialog", { name: "Create mailbox" });
	await dialog.getByLabel("Name").fill("Support");
	await dialog.getByLabel("Email address").fill("help");
	await chooseOption(dialog.getByRole("combobox", { name: "Domain" }), { label: DOMAIN });
	await expect(dialog.getByRole("checkbox", { name: "Use all domains" })).not.toBeChecked();
	await expect(page.locator("[data-startup-status]")).toHaveCount(0);
	return dialog;
}

const SHOTS: Shot[] = [
	{
		// Admin → Domains: one domain on and one switched off.
		name: "2027-01-02-domain-switch",
		theme: "light",
		viewport: { width: 1280, height: 620 },
		open: openDomainSwitch,
	},
	{
		// Admin → Domains: the Cloudflare account's domains that are not in Kite yet.
		name: "2027-01-02-cloudflare-domains",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: openCloudflareDomains,
	},
	{
		// Admin → Mailboxes: a new mailbox gets its own address unless Use all domains is turned on.
		name: "2027-01-02-new-mailbox-domains",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: openNewMailbox,
	},
	{
		name: "2026-12-31-draft-two-versions",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: openTwoVersions,
	},
	{
		// A reply closed just before a save that failed: Kite says it is not saved and offers to open it again.
		name: "2026-12-30-closed-message-unsaved-light",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: openClosedUnsaved,
	},
	{
		// Admin → Backups: a file that keeps failing says that Retry may not help and a new backup does.
		name: "2026-12-29-backup-retry-hint-light",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await seedBackupDemo();
			await page.goto("/backups?inbox=classic");
			const heading = page.getByRole("heading", { name: "Backup history" });
			await expect(
				page.getByText("Retry copying does not always help. If a file keeps failing, make a new backup.").first(),
			).toBeVisible();
			await expect(page.locator("[data-startup-status]")).toHaveCount(0);
			await heading.evaluate((node) => node.scrollIntoView({ block: "start" }));
			return page;
		},
	},
	{
		// Admin → Backups: backups and copies of mail files that wait while the database is restored.
		name: "2026-12-30-backup-waits-for-restore-light",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await mockBackupsDuringRestore(page);
			await page.goto("/backups?inbox=classic");
			const heading = page.getByRole("heading", { name: "Backup history" });
			await expect(page.getByText("this backup starts.", { exact: false })).toBeVisible();
			await expect(page.locator("[data-startup-status]")).toHaveCount(0);
			await heading.evaluate((node) => node.scrollIntoView({ block: "start" }));
			return page;
		},
	},
	{
		// Admin → Backups: while the database is restored, the page says that arriving mail is kept.
		name: "2026-12-30-mail-waits-for-restore-light",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await mockRestoreHealth(page, "running");
			await page.goto("/backups?inbox=classic");
			await expect(page.getByTestId("restore-running")).toContainText("Mail that arrives meanwhile");
			await expect(page.locator("[data-startup-status]")).toHaveCount(0);
			return page;
		},
	},
	{
		// Admin → Backups: what became of copies that a damaged list no longer named, and copies nobody could check yet.
		name: "2026-12-27-backup-found-copies-light",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await seedFoundCopiesDemo();
			await page.goto("/backups?inbox=classic");
			const heading = page.getByRole("heading", { name: "Backup history" });
			await expect(page.getByText("With 1,840 mail files", { exact: false }).first()).toBeVisible();
			await expect(page.locator("[data-startup-status]")).toHaveCount(0);
			await heading.evaluate((node) => node.scrollIntoView({ block: "start" }));
			return page;
		},
	},
	{
		// Admin → Backups: a backup made while the file storage was out of reach says what is not in it.
		name: "2026-12-26-incomplete-backup-light",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await seedBackupDemo();
			await page.goto("/backups?inbox=classic");
			const heading = page.getByRole("heading", { name: "Backup history" });
			await expect(page.getByText("incomplete", { exact: true }).first()).toBeVisible();
			await expect(page.locator("[data-startup-status]")).toHaveCount(0);
			await heading.evaluate((node) => node.scrollIntoView({ block: "start" }));
			return page;
		},
	},
	{
		// Settings → Inbox: the switch that keeps the last lists in this browser (off by default).
		name: "2026-12-22-keep-mail-in-browser-light",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await page.goto("/settings/inbox?inbox=classic");
			const toggle = page.getByRole("switch", { name: "Keep mail in this browser" });
			await toggle.scrollIntoViewIfNeeded();
			await expect(toggle).toBeVisible();
			await expect(page.locator("[data-startup-status]")).toHaveCount(0);
			return page;
		},
	},
	{
		// Calendar and Drive as rows of their own in the sidebar, between the mail folders and More.
		name: "2026-12-09-sidebar-calendar-drive",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await page.goto("/inbox?inbox=classic");
			const menu = page.getByRole("navigation", { name: "Kite", exact: true });
			await expect(menu.getByRole("link", { name: "Drive", exact: true })).toBeVisible();
			await expect(page.locator("[data-startup-status]")).toHaveCount(0);
			return page;
		},
	},
	{
		// A Settings page in the new design with its own switches.
		name: "2026-12-08-glass-settings-controls",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await page.goto("/settings/inbox?inbox=glass");
			await expect(page.getByRole("switch", { name: "Group emails into conversations" })).toBeVisible();
			await expect(page.locator(".glass-sky canvas.pixel-sky")).toBeAttached();
			return page;
		},
	},
	{
		// Calendar in the new design: the week as a sheet of glass, events as washes of their colours. The events are
		// invented and answered here, so none is left on the demo server.
		name: "2026-12-08-glass-calendar",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await page.route("**/api/calendar/events?*", (route) =>
				route.fulfill({ json: { events: demoCalendarWeek() } }),
			);
			await page.goto("/calendar?inbox=glass&date=2027-04-14");
			await expect(page.getByRole("button", { name: /Roadmap workshop/ }).first()).toBeVisible();
			await expect(page.locator("[data-startup-status]")).toHaveCount(0);
			return page;
		},
	},
	{
		// Settings in the new design: the same sky and rail, the menu and the page as sheets of glass.
		name: "2026-12-08-glass-settings",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await page.goto("/settings/appearance?inbox=glass");
			await expect(page.getByRole("switch", { name: "New inbox design (preview)" })).toBeVisible();
			await expect(page.locator(".glass-sky canvas.pixel-sky")).toBeAttached();
			return page;
		},
	},
	{
		// The composer marks an address that bounced before; Send asks once before sending to it.
		name: "2026-12-08-bounced-address-light",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: openBouncedRecipient,
	},
	{
		// The sign-in page on the pixel sky: the card, the pixel mark and the kite beside it.
		name: "2026-12-08-pixel-sky-sign-in",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await page.context().clearCookies();
			await page.goto("/login");
			await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeEnabled();
			await expect(page.locator(".glass-sky canvas.pixel-sky")).toBeAttached();
			return page;
		},
	},
	{
		// The new inbox design with nothing open, so the pixel kite and clouds show through the clear reading pane.
		name: "2026-12-08-pixel-sky-inbox",
		theme: "dark",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await page.goto("/inbox?inbox=glass");
			await expect(page.getByRole("button", { name: "Compose new email", exact: true })).toBeVisible();
			await expect(page.locator(".glass-sky canvas.pixel-sky")).toBeAttached();
			await expect(page.locator("[data-glass-skeleton]")).toHaveCount(0);
			return page;
		},
	},
	...(["light", "dark"] as const).map(
		(theme): Shot => ({
			// A new API key, a new recovery address or a password change first asks the person to confirm it is them.
			name: `2026-12-08-confirm-its-you-${theme}`,
			theme,
			viewport: { width: 1280, height: 800 },
			open: openStepUpDialog,
		}),
	),
	...(["light", "dark"] as const).map(
		(theme): Shot => ({
			// Calendar → Subscribe: the new link with Copy and the steps for Google Calendar, Outlook and iPhone.
			name: `2026-11-13-calendar-subscribe-${theme}`,
			theme,
			viewport: { width: 1280, height: 800 },
			open: openCalendarSubscribe,
		}),
	),
	{
		// The same dialog on a phone (375 px), opened from the header's overflow menu.
		name: "2026-11-13-calendar-subscribe-mobile-light",
		theme: "light",
		viewport: { width: 375, height: 812 },
		open: async (page) => {
			await openCalendarSubscribe(page);
			return page;
		},
	},
	{
		// The database update notice while it applies, in the sidebar of a short window (after the redesign).
		name: "2026-11-10-database-update-after-dark",
		theme: "dark",
		viewport: { width: 1000, height: 820 },
		open: openDatabaseUpdateSidebar,
	},
	{
		// The database update notice while it applies, in the sidebar of a short window (after the redesign).
		name: "2026-11-10-database-update-after-light",
		theme: "light",
		viewport: { width: 1000, height: 820 },
		open: openDatabaseUpdateSidebar,
	},
	{
		// The database update notice while it applies, in the sidebar of a short window (before the redesign).
		name: "2026-11-10-database-update-before-dark",
		theme: "dark",
		viewport: { width: 1000, height: 820 },
		open: openDatabaseUpdateSidebar,
	},
	{
		// The database update notice while it applies, in the sidebar of a short window (before the redesign).
		name: "2026-11-10-database-update-before-light",
		theme: "light",
		viewport: { width: 1000, height: 820 },
		open: openDatabaseUpdateSidebar,
	},
	{
		// Passkeys in Settings → Security: one passkey with when it was added and last used, and Add a passkey.
		name: "2026-11-10-passkeys-security-light",
		theme: "light",
		viewport: { width: 1280, height: 900 },
		open: openPasskeySettings,
	},
	{
		// The same section on a phone (375 px).
		name: "2026-11-10-passkeys-security-mobile-light",
		theme: "light",
		viewport: { width: 375, height: 812 },
		open: openPasskeySettings,
	},
	{
		// The sign-in page with Sign in with a passkey under the password form.
		name: "2026-11-10-passkey-sign-in-light",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: openPasskeySignIn,
	},
	{
		// The sign-in page on a phone (375 px).
		name: "2026-11-10-passkey-sign-in-mobile-light",
		theme: "light",
		viewport: { width: 375, height: 812 },
		open: openPasskeySignIn,
	},
	{
		// RTL audit: an Arabic attachment name reads right to left on its card, like the subject and the sender above it.
		name: "2026-11-10-rtl-attachment-name-light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await seedRtlAttachmentMail();
			await page.goto("/inbox");
			await page.getByRole("main").getByText(RTL_ATTACHMENT_MAIL.subject, { exact: true }).first().click();
			await expect(page.getByRole("heading", { level: 1, name: RTL_ATTACHMENT_MAIL.subject })).toBeVisible();
			await expect(page.locator('[dir="auto"]', { hasText: "فاتورة نوفمبر" }).first()).toBeVisible();
			return page;
		},
	},
	{
		// A linked WebDAV folder in Drive: the folder in the Drive menu and its files, proxied from a demo server.
		name: "2026-11-10-drive-linked-folder-light",
		theme: "light",
		viewport: { width: 1280, height: 760 },
		open: async (page) => {
			const id = await seedLinkedFolderDemo();
			await page.goto(`/drive/m/${id}`);
			await expect(page.getByRole("heading", { level: 1, name: WEBDAV_LABEL })).toBeVisible();
			await expect(page.locator('[data-drive-item="Team photo.jpg"]')).toBeVisible();
			return page;
		},
	},
	{
		// The same linked folder on a phone (375 px), with the Drive menu folded into its pill.
		name: "2026-11-10-drive-linked-folder-mobile-light",
		theme: "light",
		viewport: { width: 375, height: 760 },
		open: async (page) => {
			const id = await seedLinkedFolderDemo();
			await page.goto(`/drive/m/${id}`);
			await expect(page.getByRole("heading", { level: 1, name: WEBDAV_LABEL })).toBeVisible();
			await expect(page.locator('[data-drive-item="Team photo.jpg"]')).toBeVisible();
			return page;
		},
	},
	{
		// Sign-in for native apps: the consent screen Kite for Mac opens, every permission ticked and reading required.
		name: "2026-12-15-app-sign-in-consent-light",
		viewport: { width: 1280, height: 1000 },
		open: async (page) => {
			const { query } = await demoAppAuthorization("Kite for Mac");
			await page.goto(`/oauth/authorize?${query}`);
			await expect(page.getByRole("heading", { name: "Sign in to Kite in Kite for Mac?" })).toBeVisible();
			return page.locator("main");
		},
	},
	{
		// App sign-in with Calendar and Drive (B8): the consent screen with all seven permissions, the new ones in view.
		name: "2026-12-15-app-scopes-calendar-drive-light",
		viewport: { width: 1280, height: 1200 },
		open: async (page) => {
			const { query } = await demoAppAuthorization("Kite for Mac");
			await page.goto(`/oauth/authorize?${query}`);
			const heading = page.getByRole("heading", { name: "Sign in to Kite in Kite for Mac?" });
			await expect(heading).toBeVisible();
			await expect(page.getByRole("checkbox", { name: /^Add, change and share files/ })).toBeChecked();
			// The startup screen lies over the page until it has faded.
			await waitForStartupScreen(page);
			return page.locator("main");
		},
	},
	{
		// Settings → Apps and devices with Kite for Mac signed in.
		name: "2026-12-15-apps-and-devices-light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await connectDemoApp("Kite for Mac");
			await page.goto("/settings/apps");
			await expect(page.locator("[data-signed-in-app]").filter({ hasText: "Kite for Mac" })).toBeVisible();
			return page;
		},
	},
	{
		// MCP over OAuth: the consent screen an MCP app opens, with only Read mail ticked and a mailbox chosen.
		name: "2026-11-10-mcp-oauth-consent-light",
		viewport: { width: 1280, height: 1000 },
		open: async (page) => {
			const { query } = await demoMcpAuthorization("Claude");
			await page.goto(`/oauth/authorize?${query}`);
			await expect(page.getByRole("heading", { name: "Allow Claude to use Kite?" })).toBeVisible();
			await page.getByRole("checkbox", { name: SUPPORT_ADDRESS }).click();
			return page.locator("main");
		},
	},
	{
		// Settings → MCP apps with one app connected through OAuth.
		name: "2026-11-10-mcp-apps-settings-light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await connectDemoMcpApp("Claude");
			await page.goto("/settings/mcp-apps");
			await expect(page.locator("[data-mcp-app]").filter({ hasText: "Claude" })).toBeVisible();
			return page;
		},
	},
	{
		// All mailboxes with compact labels: a square per mailbox, a link icon for mail through a connected account, and
		// the account as a view in the sidebar.
		name: "2026-11-06-compact-labels-light",
		theme: "light",
		viewport: { width: 1280, height: 1000 },
		open: async (page) => {
			await seedCompactLabelsDemo();
			await page.addInitScript(() => localStorage.setItem("kite-all-mailboxes", "true"));
			await page.goto("/inbox");
			const rows = page.getByRole("list", { name: "Inbox" }).locator("[data-message-row]");
			await expect(rows.filter({ hasText: "Offsite agenda and travel details" }).locator("[data-via-account]")).toBeVisible();
			await expect(page.getByTestId("kite-sidebar-panel").getByRole("link", { name: "Gmail" })).toBeVisible();
			// An open message shows the reader beside the list, with its full via chip.
			await rows.filter({ hasText: "Offsite agenda and travel details" }).first().getByRole("link").first().click();
			await expect(page.getByRole("button", { name: /^via Gmail: show all mail through/ })).toBeVisible();
			return page;
		},
	},
	{
		// A connected Gmail account with Recheck authentication already finished (demo-mocks: a real Gmail sign-in
		// needs credentials this sandbox never has).
		name: "2026-11-08-connected-account-auth-recheck-light",
		theme: "light",
		viewport: { width: 1040, height: 700 },
		open: async (page) => {
			await mockConnectedAccountAuthRecheck(page);
			await page.goto("/settings/connected-accounts");
			const row = page.locator("[data-external-account]");
			await expect(row.getByRole("button", { name: "Recheck authentication" })).toBeVisible();
			await expect(row.locator("[data-auth-recheck-status]")).toContainText("found a result for 12 of 214 messages");
			return row;
		},
	},
	{
		// The For you page with the hover preview of a reply suggestion open (demo suggestions and texts from demo-mocks).
		name: "2026-11-06-for-you-preview-light",
		theme: "light",
		viewport: { width: 1280, height: 900 },
		open: async (page) => {
			await mockForYouPreview(page, await mockForYou(page));
			await page.goto("/for-you");
			const row = page.locator("[data-for-you-entry]").nth(2);
			await row.hover({ position: { x: 14, y: 10 } });
			const preview = page.locator("[data-suggestion-preview-popover]");
			await expect(preview.locator("[data-preview-block]")).toBeVisible();
			await expect(preview.getByTestId("suggestion-preview-draft")).toBeVisible();
			return page;
		},
	},
	{
		// The home view with nothing open: the For you card with the newest suggestions (demo suggestions from demo-mocks).
		name: "2026-11-06-command-center-for-you-light",
		theme: "light",
		viewport: { width: 1280, height: 900 },
		open: async (page) => {
			await mockForYou(page);
			await page.goto("/inbox");
			const card = page.getByTestId("command-center-for-you");
			await expect(card.locator("[data-for-you-card-entry]")).toHaveCount(4);
			return page.getByTestId("reading-pane-empty");
		},
	},
	{
		// The quiet bar above a message in a language the reader does not read.
		name: "2026-11-06-translate-message-light",
		theme: "light",
		viewport: { width: 1280, height: 700 },
		open: async (page) => {
			await openThaiMail(page);
			return page.locator("[data-reader-scroll]");
		},
	},
	{
		// The same message translated, with an answer written here so the picture reads as real English.
		name: "2026-11-06-translated-message-light",
		theme: "light",
		viewport: { width: 1280, height: 700 },
		open: async (page) => {
			await page.route("**/api/messages/*/translation?*", (route) =>
				route.fulfill({
					json: {
						translation: {
							target: "en",
							sourceLanguage: "th",
							subject: THAI_MAIL_TRANSLATED.subject,
							html: THAI_MAIL_TRANSLATED.html,
							text: null,
							cut: false,
							quotedPending: false,
							model: "demo-model",
						},
					},
				}),
			);
			await openThaiMail(page);
			await page.getByRole("button", { name: "Translate to English" }).click();
			await expect(page.getByTestId("translation-bar")).toContainText("Translated from Thai");
			await expect(page.frameLocator('iframe[title="Message body"]').last().getByText("Bangkok")).toBeVisible();
			return page.locator("[data-reader-scroll]");
		},
	},
	...(["light", "dark"] as const).flatMap((theme): Shot[] => [
		{
			// The reader's mailing-list notice with Unsubscribe and the close button (upstream Mailflare #279).
			name: `2026-11-13-mailing-list-notice-${theme}`,
			theme,
			viewport: { width: 1280, height: 640 },
			open: async (page) => {
				await openMailingListMail(page);
				return page.locator("[data-reader-scroll]");
			},
		},
		{
			name: `2026-11-13-mailing-list-notice-mobile-${theme}`,
			theme,
			viewport: { width: 390, height: 760 },
			open: async (page) => {
				await openMailingListMail(page);
				return page;
			},
		},
	]),
	{
		// The reader's calm warning for a sender that failed SPF, DKIM and DMARC, with its thread badge.
		name: "2026-11-08-sender-auth-warning-light",
		theme: "light",
		viewport: { width: 1280, height: 700 },
		open: async (page) => {
			await openSenderAuthMail(page);
			return page.locator("[data-reader-scroll]");
		},
	},
	{
		// Settings → Connected accounts → Two-way sync: the choices per direction, with a demo account at the fake server.
		name: "2026-11-06-two-way-sync-light",
		theme: "light",
		viewport: { width: 1100, height: 1100 },
		open: async (page) => {
			demoTwoWay ??= await startFakeImap({
				authPlain: true,
				specialUse: true,
				move: true,
				uidplus: true,
				users: { "demo.account@example.test": "app-password" },
				folders: { INBOX: [], Trash: [], Junk: [], Archive: [] },
				folderAttributes: { Trash: ["\\Trash"], Junk: ["\\Junk"], Archive: ["\\Archive"] },
			});
			await page.goto("/settings/connected-accounts");
			await page.evaluate(
				async ({ port, kitePassword }) => {
					const { mailboxes } = (await (await fetch("/api/mailboxes")).json()) as { mailboxes: { id: string }[] };
					const response = await fetch("/api/external-accounts", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							address: "demo.account@example.test",
							preset: "other",
							mailboxId: mailboxes[0].id,
							imap: { host: "127.0.0.1", port, security: "starttls" },
							password: "app-password",
							kitePassword,
						}),
					});
					// Connected on an earlier try of this shot is as good.
					if (!response.ok && response.status !== 409) throw new Error(await response.text());
				},
				{ port: demoTwoWay.port, kitePassword: ADMIN.password },
			);
			await page.reload();
			const panel = page.locator('[data-account-two-way="demo.account@example.test"]');
			await panel.getByRole("button", { name: "Two-way sync" }).click();
			const choose = async (name: string, label: string) => {
				await panel.getByRole("combobox", { name, exact: true }).click();
				await page.getByRole("listbox").getByRole("option", { name: label, exact: true }).click();
			};
			await choose("Delete in Kite", "Move to the provider's Trash");
			await choose("Read, unread and star in Kite", "On");
			await choose("Deleted or moved out of the Inbox", "Move to Kite's Trash");
			await expect(panel.getByRole("combobox", { name: "Deleted or moved out of the Inbox" })).toHaveText(/Kite's Trash/);
			return panel;
		},
	},
	{
		// Settings → Import → IMAP → Whole account: each folder's size and the totals the import adds.
		name: "2026-11-05-import-sizes-light",
		theme: "light",
		viewport: { width: 1500, height: 1000 },
		open: async (page) => {
			demoImap ??= await startFakeImap({
				authPlain: true,
				folders: {
					INBOX: demoFolder(480, 38_000, "Inbox"),
					Sent: demoFolder(120, 21_000, "Sent"),
					"Projects/Receipts": demoFolder(64, 52_000, "Receipt"),
				},
			});
			await page.goto("/settings/import");
			await page.locator("#import-source").click();
			await page.getByRole("option", { name: "IMAP", exact: true }).click();
			await page.locator("#imap-security").click();
			await page.getByRole("option", { name: "STARTTLS (port 143)" }).click();
			await page.locator("#imap-host").fill("127.0.0.1");
			await page.locator("#imap-port").fill(String(demoImap.port));
			await page.locator("#imap-username").fill("user@example.test");
			await page.locator("#imap-password").fill("app-password");
			await page.getByRole("button", { name: "Show folders" }).click();
			const table = page.getByRole("table", { name: "Folders to import" });
			await expect(table.locator("tbody tr")).toHaveCount(3);
			await expect(table.locator('[data-size="exact"]')).toHaveCount(3);
			const totals = page.getByTestId("import-size-total");
			await expect(totals.locator('[data-total="database"]')).toBeVisible();
			// Only the folder table and the totals are the subject: hide the sign-in fields.
			await page.evaluate(() => {
				const hide = (selector: string, ancestor: string) =>
					document.querySelector<HTMLElement>(selector)?.closest<HTMLElement>(ancestor)?.style.setProperty("display", "none");
				hide("#imap-host", "div.grid");
				hide("#imap-username", "div.grid");
				hide("#imap-security", "div.space-y-2");
				hide("#imap-mode", "div.space-y-2");
			});
			return page.locator("form").filter({ has: table });
		},
	},
	{
		// Admin overview → Database with two updates waiting (the status is faked, no migration is pending in the demo).
		name: "2026-11-06-update-database-light",
		theme: "light",
		viewport: { width: 1000, height: 900 },
		open: async (page) => {
			await page.route("**/api/admin/migrations", (route) =>
				route.fulfill({
					json: {
						ready: false,
						unknown: [],
						pending: ["0091_add_mailbox_ai_disabled.sql", "0092_add_mailbox_ai_disabled_at.sql"],
					},
				}),
			);
			await page.goto("/admin");
			const panel = page.getByRole("region", { name: "Pending database updates" });
			await expect(panel).toBeVisible();
			await panel.scrollIntoViewIfNeeded();
			return panel;
		},
	},
	{
		// Admin → Agent → Search by meaning, on and partway through an indexing backfill (the progress is faked for a clean demo).
		name: "2026-11-08-semantic-search-admin-light",
		theme: "light",
		viewport: { width: 1000, height: 900 },
		open: async (page) => {
			await page.route("**/api/admin/semantic-search", (route) =>
				route.fulfill({
					json: {
						ready: true,
						settings: {
							enabled: true,
							embeddingProvider: null,
							compatibleBaseUrl: null,
							backfillCursor: { createdAt: 1, id: "m0" },
							backfillPaused: false,
							backfillCapShare: 50,
						},
						counts: { pending: 140, running: 0, indexed: 860, skipped: 12, failed: 0, eligibleUnqueued: 0 },
						estimatedCostUsd: 0.02,
					},
				}),
			);
			await page.goto("/agent#semantic-search");
			const card = page.getByTestId("semantic-search-admin-settings");
			await expect(card).toBeVisible();
			await card.scrollIntoViewIfNeeded();
			return card;
		},
	},
	{
		// The "By meaning" chip in the mail search box, on, typing a query that will also look for mail with the
		// same meaning. C-4 of review round 3: the chip only renders while search by meaning is available for the
		// install, which is off on the seeded e2e server (as everywhere, off by default), so `GET /api/mailboxes`'s
		// `semanticSearchAvailable` is patched true here rather than flipping the real, shared admin setting (which
		// would leak into every other shot run after this one in the same, sequential, single-worker suite); the
		// chip is then clicked on rather than assuming its stored per-browser default, since an earlier capture in
		// the same browser session could otherwise leave it off. The viewport is desktop width (C-4 of review round
		// 4: at 760px, below Tailwind's md breakpoint, the mobile compose FAB floats over the search box's end and
		// hides the clear button).
		name: "2026-11-08-search-by-meaning-light",
		theme: "light",
		viewport: { width: 900, height: 160 },
		open: async (page) => {
			await page.route("**/api/mailboxes", async (route) => {
				const response = await route.fetch();
				const body = (await response.json()) as Record<string, unknown>;
				await route.fulfill({ response, json: { ...body, semanticSearchAvailable: true } });
			});
			await page.goto("/inbox");
			const panel = page.getByTestId("mail-search-panel");
			const search = panel.getByRole("textbox", { name: /Search mail/ });
			await search.click();
			await search.fill("invoice");
			const chip = panel.getByRole("button", { name: "By meaning" });
			await expect(chip).toBeVisible();
			if ((await chip.getAttribute("aria-pressed")) !== "true") await chip.click();
			await expect(chip).toHaveAttribute("aria-pressed", "true");
			return panel;
		},
	},
	{
		// Admin overview → the "Get started" checklist, part done and part not (the state is faked for a clean demo).
		name: "2026-11-07-onboarding-checklist-light",
		theme: "light",
		viewport: { width: 1000, height: 1500 },
		open: async (page) => {
			await page.route("**/api/admin/onboarding-checklist", (route) =>
				route.fulfill({
					json: {
						dismissed: false,
						items: [
							{
								id: "domain",
								title: "Connect a domain",
								detail:
									"Mail for this domain is routed through Cloudflare Email Routing by default, or through Resend, Amazon SES or your own mail server. Every message is checked for spam and an unknown sender's first message is held by the Screener before it reaches the inbox.",
								href: "/domains",
								hrefLabel: "Open Domains",
								docHref: "providers.md",
								docLabel: "Sending and receiving providers",
								done: true,
							},
							{
								id: "mailbox",
								title: "Create a mailbox",
								detail:
									"Each mailbox is its own inbox someone signs in to. A shared mailbox lets several people read and reply from the same address.",
								href: "/mailboxes",
								hrefLabel: "Open Mailboxes",
								done: true,
							},
							{
								id: "invite",
								title: "Invite your team",
								detail: "Add an account for each person who should sign in, then create a mailbox for them.",
								href: "/accounts",
								hrefLabel: "Open Accounts",
								done: false,
							},
							{
								id: "modules",
								title: "Review the modules",
								detail:
									"Calendar, Booking, Email templates, Mail import, Money Watch and Drive can each be turned off for the whole install or for one person. Turning one off hides it; it never deletes its data.",
								href: "/modules",
								hrefLabel: "Open Modules",
								docHref: "modules.md#what-off-does",
								docLabel: "What off does",
								done: false,
							},
							{
								id: "spam",
								title: "Turn on phishing and malware lookups",
								detail:
									"A free abuse.ch key lets Kite check risky links and attachments against the URLhaus and ThreatFox threat lists; those two outside services are the only thing a key sends mail data to. Kite's own spam and phishing filters run either way.",
								href: "/general#threat-lookups",
								hrefLabel: "Open General",
								docHref: "spam-protection.md#urlhaus-and-threatfox-lookups-optional",
								docLabel: "URLhaus and ThreatFox lookups",
								done: false,
							},
							{
								id: "assistant",
								title: "Connect an AI provider",
								detail:
									"Kite's assistant can triage mail, draft replies and find subscriptions once an AI provider is connected and tested. Mail only leaves this install when the assistant is on, and only to the provider chosen here.",
								href: "/agent#ai-provider",
								hrefLabel: "Open Agent",
								docHref: "assistant.md#ai-providers",
								docLabel: "AI providers",
								done: true,
							},
							{
								id: "backups",
								title: "Turn on backups",
								detail: "A daily backup protects the database if something goes wrong. Turn on automatic backups or run one now.",
								href: "/backups",
								hrefLabel: "Open Backups",
								docHref: "operations.md#full-backups",
								docLabel: "Full backups",
								done: true,
							},
							{
								id: "updates",
								title: "Keep the database up to date",
								detail:
									"A release sometimes needs a database update. Apply a pending one so new mail keeps appearing and every page keeps working.",
								href: "/admin#database",
								hrefLabel: "Open the database update",
								done: true,
							},
						],
					},
				}),
			);
			await page.goto("/admin");
			const card = page.getByTestId("onboarding-checklist");
			await expect(card).toBeVisible();
			await expect(card.getByTestId("onboarding-item-updates")).toBeVisible();
			await card.scrollIntoViewIfNeeded();
			return card;
		},
	},
	{
		// Admin → Storage → Cold storage: a mail rule moved to a demo store, Drive's rule on but not run yet.
		name: "2026-11-08-cold-storage-light",
		theme: "light",
		viewport: { width: 1100, height: 1200 },
		open: async (page) => {
			await page.route("**/api/admin/storage/cold", (route) =>
				route.fulfill({
					json: {
						rules: [
							{ objectClass: "mail", afterDays: 180, minBytes: 0, target: "sto_demo", enabled: true, updatedAt: "2026-11-08T00:00:00.000Z" },
							{ objectClass: "drive", afterDays: 365, minBytes: 10_485_760, target: "r2-ia", enabled: true, updatedAt: "2026-11-08T00:00:00.000Z" },
							{ objectClass: "backups", afterDays: 90, minBytes: 0, target: "r2-ia", enabled: false, updatedAt: null },
						],
						jobs: [
							{
								objectClass: "mail",
								status: "completed",
								objectsDone: 482,
								bytesDone: 212_000_000,
								errors: 0,
								lastError: null,
								startedAt: "2026-11-08T02:00:00.000Z",
								finishedAt: "2026-11-08T02:04:00.000Z",
							},
						],
						iaAvailable: true,
					},
				}),
			);
			await page.route("**/api/admin/storage", (route) =>
				route.fulfill({
					json: {
						directUploadsReminder: { show: false, setup: null },
						defaultStore: { id: "default", name: "Cloudflare R2", kind: "r2", directUploads: true, leftoverCount: 0 },
						leftovers: NO_LEFTOVERS,
						stores: [
							{
								id: "sto_demo",
								name: "Backblaze archive",
								provider: "b2",
								endpoint: "s3.us-west-002.backblazeb2.com",
								region: "us-west-002",
								bucket: "kite-archive",
								addressing: "path",
								keyHint: "9f2c",
								sameAsBinding: false,
								status: "ok",
								lastCheckedAt: "2026-11-08T00:00:00.000Z",
								lastError: null,
								source: "database",
								blocked: null,
								usedBy: [],
							},
						],
						routes: [],
						migrations: [],
						usage: {
							mail: { objects: 12_400, bytes: 4_900_000_000 },
							drive: { objects: 860, bytes: 1_800_000_000 },
							backups: { objects: 14, bytes: 2_100_000_000 },
						},
						encryptionReady: true,
						migrationPending: false,
						endpointPolicy: { allowInsecure: false, allowPrivate: false },
						runtime: "workers",
					},
				}),
			);
			await page.goto("/storage");
			const section = page.locator("section", { has: page.getByRole("heading", { name: "Cold storage" }) });
			await expect(section).toBeVisible();
			await expect(section.locator('[data-cold-rule="mail"]').getByRole("status")).toHaveText("Up to date");
			await section.scrollIntoViewIfNeeded();
			return section;
		},
	},
	{
		// Admin → Storage: Delete leftovers on a store, and the Leftover copies card with the automatic cleanup.
		name: "2026-11-10-delete-leftovers-light",
		theme: "light",
		viewport: { width: 1280, height: 1200 },
		open: async (page) => {
			await page.route("**/api/admin/storage/cold", (route) =>
				route.fulfill({ json: { rules: [], jobs: [], iaAvailable: true } }),
			);
			await page.route("**/api/admin/storage", (route) =>
				route.fulfill({
					json: {
						directUploadsReminder: { show: false, setup: null },
						defaultStore: { id: "default", name: "Cloudflare R2", kind: "r2", directUploads: true, leftoverCount: 0 },
						leftovers: {
							available: true,
							settings: { automatic: false, graceDays: 7 },
							lastRun: {
								at: "2026-11-09T14:12:00.000Z",
								trigger: "manual",
								storeId: "sto_old",
								checked: 25,
								deleted: 21,
								cleared: 1,
								kept: { backup: 3 },
								skipped: null,
							},
							total: 37,
							due: 31,
							kept: { backup: 3, cold_target: 2 },
							byStore: { sto_old: 37 },
						},
						stores: [
							{
								id: "sto_old",
								name: "Old Backblaze bucket",
								provider: "b2",
								endpoint: "s3.us-west-002.backblazeb2.com",
								region: "us-west-002",
								bucket: "kite-archive-2025",
								addressing: "path",
								keyHint: "9f2c",
								sameAsBinding: false,
								status: "ok",
								lastCheckedAt: "2026-11-09T00:00:00.000Z",
								lastError: null,
								source: "database",
								blocked: null,
								usedBy: [],
								leftoverCount: 37,
							},
						],
						routes: [],
						migrations: [],
						usage: {
							mail: { objects: 12_400, bytes: 4_900_000_000 },
							drive: { objects: 860, bytes: 1_800_000_000 },
							backups: { objects: 14, bytes: 2_100_000_000 },
						},
						encryptionReady: true,
						migrationPending: false,
						endpointPolicy: { allowInsecure: false, allowPrivate: false },
						runtime: "workers",
					},
				}),
			);
			await page.goto("/storage");
			const stores = page.locator("section", { has: page.getByRole("heading", { name: "Stores" }) });
			await expect(stores.getByText("37 leftover copies from cold storage moves.")).toBeVisible();
			const card = page.locator("section", { has: page.getByRole("heading", { name: "Leftover copies" }) });
			await expect(card.getByText("37 leftover copies tracked, 31 past the grace period.")).toBeVisible();
			// Both sections, side by side in one picture: the store row's action and the card below the others.
			await page.evaluate(() => {
				const main = document.querySelector("main") ?? document.body;
				const sections = [...main.querySelectorAll("section")];
				for (const section of sections) {
					const heading = section.querySelector("h2")?.textContent ?? "";
					if (heading !== "Stores" && heading !== "Leftover copies") (section as HTMLElement).style.display = "none";
				}
			});
			// The column holding both sections (the page header stays out).
			const column = stores.locator("xpath=..");
			await page.evaluate(() => {
				const header = document.querySelector("main h1")?.closest("header, div");
				if (header) (header as HTMLElement).style.display = "none";
			});
			await column.scrollIntoViewIfNeeded();
			return column;
		},
	},
	{
		// Admin → Storage → Stores: the read-only leftover count on a store still holding tracked candidates.
		name: "2026-11-09-leftover-count-light",
		theme: "light",
		viewport: { width: 1100, height: 500 },
		open: async (page) => {
			await page.route("**/api/admin/storage/cold", (route) =>
				route.fulfill({ json: { rules: [], jobs: [], iaAvailable: true } }),
			);
			await page.route("**/api/admin/storage", (route) =>
				route.fulfill({
					json: {
						directUploadsReminder: { show: false, setup: null },
						defaultStore: { id: "default", name: "Cloudflare R2", kind: "r2", directUploads: true, leftoverCount: 0 },
						leftovers: NO_LEFTOVERS,
						stores: [
							{
								id: "sto_demo",
								name: "Backblaze archive",
								provider: "b2",
								endpoint: "s3.us-west-002.backblazeb2.com",
								region: "us-west-002",
								bucket: "kite-archive",
								addressing: "path",
								keyHint: "9f2c",
								sameAsBinding: false,
								status: "ok",
								lastCheckedAt: "2026-11-08T00:00:00.000Z",
								lastError: null,
								source: "database",
								blocked: null,
								usedBy: ["mail"],
								leftoverCount: 37,
							},
						],
						routes: [],
						migrations: [],
						usage: {
							mail: { objects: 12_400, bytes: 4_900_000_000 },
							drive: { objects: 860, bytes: 1_800_000_000 },
							backups: { objects: 14, bytes: 2_100_000_000 },
						},
						encryptionReady: true,
						migrationPending: false,
						endpointPolicy: { allowInsecure: false, allowPrivate: false },
						runtime: "workers",
					},
				}),
			);
			await page.goto("/storage");
			const section = page.locator("section", { has: page.getByRole("heading", { name: "Stores" }) });
			await expect(section.getByText("37 leftover copies from cold storage moves")).toBeVisible();
			await section.scrollIntoViewIfNeeded();
			return section;
		},
	},
	{
		// Settings → Connected accounts → Connect account: Mail goes to → New mailbox for this account.
		name: "2026-11-05-new-mailbox-light",
		theme: "light",
		viewport: { width: 900, height: 1000 },
		open: async (page) => {
			await page.goto("/settings/connected-accounts");
			await page.getByRole("button", { name: "Connect account" }).click();
			const dialog = page.getByRole("dialog", { name: "Connect an account" });
			await dialog.getByLabel("Email address").fill("jane.demo@example.test");
			await dialog.getByLabel("Email address").blur();
			await dialog.locator("#external-mailbox").click();
			await page.getByRole("option", { name: "New mailbox for this account…" }).click();
			await expect(dialog.getByLabel("Mailbox name")).toHaveValue("jane.demo-example");
			return dialog;
		},
	},

	{
		name: "2026-11-02-mobile-tab-bar-light",
		theme: "light",
		viewport: { width: 390, height: 844 },
		open: async (page) => {
			await page.goto("/inbox");
			await expect(page.getByRole("navigation", { name: "Primary" })).toBeVisible();
			await expect(page.getByRole("main").getByText(THREAD[0]!.subject).first()).toBeVisible();
			return page;
		},
	},
	...(["light", "dark"] as const).map(
		(theme): Shot => ({
			name: `2026-11-02-admin-cards-${theme}`,
			theme,
			viewport: { width: 1280, height: 800 },
			open: async (page) => {
				await page.goto("/admin");
				await expect(page.getByTestId("backup-health-card")).toBeVisible();
				const cards = page.locator("#database").locator("xpath=..");
				await cards.scrollIntoViewIfNeeded();
				return cards;
			},
		}),
	),
	...(["light", "dark"] as const).map(
		(theme): Shot => ({
			name: `2026-11-02-account-rows-${theme}`,
			theme,
			viewport: { width: 1280, height: 800 },
			open: async (page) => {
				await page.goto("/accounts");
				await expect(page.getByRole("link", { name: /Demo User/ })).toBeVisible();
				return page.getByRole("main");
			},
		}),
	),
	...(["light", "dark"] as const).map(
		(theme): Shot => ({
			name: `2026-11-02-list-chips-${theme}`,
			theme,
			viewport: { width: 1280, height: 800 },
			open: async (page) => {
				await page.goto("/inbox");
				const chips = page.getByRole("group", { name: "Show" });
				await expect(chips.getByRole("button", { name: "Primary" })).toHaveAttribute("aria-pressed", "true");
				await expect(page.getByRole("main").getByText(THREAD[0]!.subject).first()).toBeVisible();
				return page.getByRole("complementary").filter({ has: chips });
			},
		}),
	),
	...(["light", "dark"] as const).map(
		(theme): Shot => ({
			name: `2026-11-02-drive-empty-${theme}`,
			theme,
			viewport: { width: 1280, height: 800 },
			open: async (page) => {
				await page.goto("/drive/trash");
				await expect(page.getByText("The trash is empty")).toBeVisible();
				return page;
			},
		}),
	),
	...(["light", "dark"] as const).map(
		(theme): Shot => ({
			name: `2026-11-02-calendar-frame-${theme}`,
			theme,
			viewport: { width: 1280, height: 800 },
			open: async (page) => {
				await page.goto("/calendar");
				await expect(page.getByRole("button", { name: "New event" })).toBeVisible();
				await expect(page.getByRole("navigation", { name: "Calendar sections" })).toBeVisible();
				await expect(page.locator("[data-upcoming-events]").getByRole("button").first()).toBeVisible();
				return page;
			},
		}),
	),
	...(["light", "dark"] as const).map(
		(theme): Shot => ({
			name: `2026-11-02-drive-frame-${theme}`,
			theme,
			viewport: { width: 1280, height: 800 },
			open: async (page) => {
				await page.goto("/drive");
				await expect(page.getByRole("complementary", { name: "Drive menu" })).toBeVisible();
				await expect(page.locator("[data-drive-item]").first()).toBeVisible();
				return page;
			},
		}),
	),
	...(["light", "dark"] as const).map(
		(theme): Shot => ({
			name: `2026-11-02-fold-two-panes-${theme}`,
			theme,
			viewport: { width: 884, height: 1104 },
			open: async (page) => {
				// The "two" override forces the unfolded layout, the same panes an unfolded foldable shows.
				await page.addInitScript(() => {
					localStorage.setItem("kite-fold-layout", "two");
				});
				await page.goto("/inbox");
				await expect(page.locator("html")).toHaveAttribute("data-fold-posture", "unfolded");
				await page
					.getByRole("main")
					.getByText(THREAD[0]!.subject, { exact: true })
					.first()
					.click();
				await expect(page.getByRole("heading", { level: 1, name: THREAD[0]!.subject })).toBeVisible();
				const list = page.getByRole("main").locator("[data-density]");
				await expect(list.getByText(THREAD[0]!.subject, { exact: true })).toBeVisible();
				return page;
			},
		}),
	),
	{
		// The public home page for a visitor: the mailbox whose emails are the page's content, with the Welcome email open.
		name: "2026-11-02-home-page",
		viewport: { width: 1440, height: 900 },
		open: async (page) => {
			await page.context().clearCookies();
			await page.goto("/");
			await page.locator('[data-hydrated="true"]').waitFor();
			await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
			await expect(page.getByRole("banner").getByRole("link", { name: "Sign in" })).toBeVisible();
			return page;
		},
	},
	{
		// The home page's Inbox with its invented example mails, one open with the drafted-reply suggestion.
		name: "2026-11-03-home-examples",
		viewport: { width: 1440, height: 900 },
		open: async (page) => {
			await page.context().clearCookies();
			await page.goto("/#sample-launch-plan");
			await page.locator('[data-hydrated="true"]').waitFor();
			await expect(page.getByText("Suggestion, nothing sent")).toBeVisible();
			return page;
		},
	},
	...(["light", "dark"] as const).map(
		(theme): Shot => ({
			name: `2026-11-04-rtl-composer-${theme}`,
			theme,
			viewport: { width: 1280, height: 800 },
			open: async (page) => {
				await page.goto("/inbox");
				await page.getByRole("button", { name: "Compose" }).click();
				const to = page.getByLabel("To", { exact: true });
				await to.fill("lena@contoso.test");
				await to.press("Enter");
				await page.getByLabel("Subject").fill("ملاحظات مراجعة التصميم");
				const body = page.getByRole("textbox", { name: "Message body" });
				await body.click();
				await body.pressSequentially("شكرًا ليلى على الملاحظات، سأرسل النسخة الجديدة غدًا.");
				await page.keyboard.press("Enter");
				await body.pressSequentially("Thanks Lena, the new version follows tomorrow.");
				await expect(body.locator("> div")).toHaveCount(2);
				return page.locator("form").filter({ has: page.getByRole("button", { name: "Close composer" }) });
			},
		}),
	),
	...(["light", "dark"] as const).map(
		(theme): Shot => ({
			name: `2026-11-04-rtl-message-${theme}`,
			theme,
			viewport: { width: 1280, height: 800 },
			open: async (page) => {
				await seedRtlMail();
				await page.goto("/inbox");
				await page.getByRole("main").getByText(RTL_MAIL[0]!.subject, { exact: true }).first().click();
				await expect(page.getByRole("heading", { level: 1, name: RTL_MAIL[0]!.subject })).toBeVisible();
				await expect(page.frameLocator('iframe[title="Message body"]').getByText("مرحباً،")).toBeVisible();
				return page;
			},
		}),
	),
	...(["light", "dark"] as const).map(
		(theme): Shot => ({
			name: `2026-11-04-rtl-interface-${theme}`,
			theme,
			viewport: { width: 1280, height: 800 },
			open: async (page) => {
				await page.addInitScript(() => {
					localStorage.setItem("kite-layout-sync", "off");
					localStorage.setItem("kite-interface-direction", "rtl");
				});
				await seedRtlMail();
				await page.goto("/inbox");
				await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
				await page.getByRole("main").getByText(RTL_MAIL[0]!.subject, { exact: true }).first().click();
				await expect(page.frameLocator('iframe[title="Message body"]').getByText("مرحباً،")).toBeVisible();
				return page;
			},
		}),
	),
	{
		name: "2026-11-02-whats-new-images",
		viewport: { width: 1100, height: 760 },
		open: async (page) => {
			await page.goto("/inbox");
			await page.getByRole("button", { name: /^Updated / }).click();
			const dialog = page.getByRole("dialog", { name: /What's new in Kite/ });
			await dialog
				.getByRole("navigation", { name: "Releases" })
				.getByRole("button", { name: /^2026\.11\.01\.2/ })
				.click();
			const thumbnail = dialog.getByRole("button", { name: /command center in light mode/i });
			await thumbnail.scrollIntoViewIfNeeded();
			await expect(thumbnail).toBeVisible();
			await expect.poll(() => dialog.locator("img").evaluateAll((images) => images.every((image) => (image as HTMLImageElement).complete))).toBe(true);
			return dialog;
		},
	},
	{
		// The pager shares a row with the first section label of the Inbox list beside an open message.
		name: "2026-11-05-list-pager-inline",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await seedPagedMail();
			await page.goto("/inbox");
			await page.getByRole("main").getByText("Weekly digest 24", { exact: true }).first().click();
			await expect(page.getByRole("heading", { level: 1, name: "Weekly digest 24" })).toBeVisible();
			await expect(page.getByRole("button", { name: "Next page" })).toBeVisible();
			return page;
		},
	},
	{
		// The Spam list header once three invented reports are checked: the bulk toolbar's text labels next to
		// its icons, where only unlabelled icons far from the list used to show. A list resized wide enough
		// (what fits is measured against the panel's actual width, not a fixed breakpoint) gives every action
		// room, as a full-width list or a phone also can.
		name: "2026-11-08-easier-selection-light",
		theme: "light",
		// Wider than the other shots: the split layout only grants the list panel the width it asks for once
		// the reading pane beside it still gets its own reserved minimum out of what is left.
		viewport: { width: 1650, height: 420 },
		open: async (page) => {
			await seedSpamSelectionDemo();
			await page.addInitScript(() => localStorage.setItem("kite-column-width:message-list", "1000"));
			await page.goto("/spam");
			const rows = page.locator("[data-message-row]");
			// The seeded admin account already holds one spam example of its own; only check the three delivered here.
			for (const [, , subject] of SPAM_SELECTION_MAIL) {
				const row = rows.filter({ has: page.getByText(subject, { exact: true }) });
				await expect(row).toBeVisible();
				await row.getByRole("checkbox").check();
			}
			const toolbar = page.getByTestId("bulk-toolbar");
			await expect(toolbar.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
			await expect(toolbar.getByRole("button", { name: "Archive", exact: true })).toBeVisible();
			await expect(toolbar.getByRole("button", { name: "Mark as read" })).toBeVisible();
			await expect(toolbar.getByRole("button", { name: "Delete forever" })).toBeVisible();
			await expect(toolbar.getByRole("button", { name: "Not spam" })).toBeVisible();
			await expect(toolbar.getByRole("button", { name: "Move to", exact: true })).toBeVisible();
			await expect(toolbar.getByRole("button", { name: "More actions" })).toHaveCount(0);
			return page.locator("#kite-message-list-panel");
		},
	},
	{
		// The same Spam list at its default, unresized width: none of the individual actions has room next to
		// the selected count, so they all fold into "More actions" instead of clipping off the edge the way
		// they used to; Clear selection and More actions itself always stay reachable.
		name: "2026-11-08-easier-selection-narrow-light",
		theme: "light",
		viewport: { width: 1280, height: 420 },
		open: async (page) => {
			await seedSpamSelectionDemo();
			await page.goto("/spam");
			const rows = page.locator("[data-message-row]");
			for (const [, , subject] of SPAM_SELECTION_MAIL) {
				const row = rows.filter({ has: page.getByText(subject, { exact: true }) });
				await expect(row).toBeVisible();
				await row.getByRole("checkbox").check();
			}
			await expect(page.getByText(`${SPAM_SELECTION_MAIL.length} selected`)).toBeVisible();
			await expect(page.getByRole("button", { name: "More actions" })).toBeVisible();
			return page.locator("#kite-message-list-panel");
		},
	},
	...(
		[
			["2026-11-06-interface-dutch", "nl", "Accountmenu openen"],
			["2026-11-06-interface-arabic", "ar", null],
		] as const
	).map(
		([name, language, accountMenu]): Shot => ({
			// The shell in a translated language: Dutch with the account menu open on Language, Arabic showing the mirror.
			name,
			theme: "light",
			viewport: { width: 1280, height: 860 },
			open: async (page) => {
				await seedDemoData();
				await page.addInitScript(
					(value) => {
						localStorage.setItem("kite-layout-sync", "off");
						localStorage.setItem("kite-interface-language", value);
					},
					language,
				);
				await page.goto("/inbox");
				await expect(page.locator("#kite-sidebar-panel")).toBeVisible();
				await expect(page.locator("[data-message-row]").first()).toBeVisible();
				if (accountMenu) {
					await page.getByRole("button", { name: accountMenu }).click();
					await expect(page.getByRole("radiogroup").last()).toBeVisible();
				}
				return page;
			},
		}),
	),
	{
		// Money Watch's Payments tab: invented receipts, an invoice and a refund with month totals per currency. Before the
		// No AI shot, which turns AI off for the mailbox these are delivered to.
		name: "2026-11-07-money-watch-payments-light",
		theme: "light",
		viewport: { width: 1280, height: 900 },
		open: async (page) => {
			await seedPaymentsDemo();
			await page.goto("/finance?tab=payments");
			await expect(page.locator("[data-payment-row]").first()).toBeVisible();
			await expect(page.locator("[data-payment-month]").first()).toBeVisible();
			return page.locator("[data-finance-page]");
		},
	},
	{
		// Payment categories and the CSV export on the Payments tab: a category beside obvious vendors, the category filter
		// and the Export CSV button, over the same invented Payments demo data (desktop, then a 375px phone).
		name: "2026-11-10-money-watch-payment-categories-light",
		theme: "light",
		viewport: { width: 1280, height: 900 },
		open: async (page) => {
			await seedPaymentsDemo();
			await page.goto("/finance?tab=payments");
			await expect(page.locator("[data-payment-row]").first()).toBeVisible();
			await expect(page.locator("[data-payment-category]").first()).toBeVisible();
			await expect(page.locator("[data-payment-export]")).toBeVisible();
			return page.locator("[data-finance-page]");
		},
	},
	{
		name: "2026-11-10-money-watch-payment-categories-phone-light",
		theme: "light",
		viewport: { width: 375, height: 1250 },
		open: async (page) => {
			await seedPaymentsDemo();
			await page.goto("/finance?tab=payments");
			await expect(page.locator("[data-payment-row]").first()).toBeVisible();
			await expect(page.locator("[data-payment-category]").first()).toBeVisible();
			await expect(page.locator("[data-payment-export]")).toBeVisible();
			return page;
		},
	},
	{
		// "Keep receipts": the per-user setting and the "Save receipts for existing payments" backfill, open over the
		// same invented Payments demo data.
		name: "2026-11-08-money-watch-keep-receipts",
		theme: "light",
		viewport: { width: 1280, height: 900 },
		open: async (page) => {
			await seedPaymentsDemo();
			await page.goto("/finance?tab=payments");
			await expect(page.locator("[data-payment-row]").first()).toBeVisible();
			await page.getByRole("button", { name: "Keep receipts" }).click();
			const dialog = page.getByRole("dialog", { name: "Keep receipts" });
			await expect(dialog.getByRole("switch", { name: "Keep receipts" })).toBeVisible();
			return dialog;
		},
	},
	{
		// Scan last 90 days partway through: the status line's own progress, over the real seeded rows (the scan status
		// itself is faked, since a real scan of this little demo mail finishes before a screenshot could catch it running).
		name: "2026-11-08-money-watch-scan-progress-light",
		theme: "light",
		viewport: { width: 1280, height: 900 },
		open: async (page) => {
			await seedPaymentsDemo();
			await page.route("**/api/finance/payments", async (route) => {
				const response = await route.fetch();
				const data = (await response.json()) as object;
				await route.fulfill({
					response,
					json: { ...data, scan: { status: "running", scanned: 42, recorded: 3, skipped: 0 } },
				});
			});
			await page.goto("/finance?tab=payments");
			await expect(page.locator("[data-payment-scan-status]")).toContainText("Scanning the last 90 days");
			return page.locator("[data-finance-page]");
		},
	},
	{
		// The assistant panel's settings: No AI for this mailbox, turned on (it stays on in the e2e state afterwards).
		name: "2026-11-05-mailbox-no-ai",
		viewport: { width: 1280, height: 900 },
		open: async (page) => {
			await page.goto("/inbox");
			const toggle = page.getByRole("button", { name: /^(Open|Close) email assistant$/ });
			await expect(toggle).toBeVisible();
			if ((await toggle.getAttribute("aria-label")) === "Open email assistant") await toggle.click({ timeout: 45_000 });
			const panel = page.locator("#email-assistant-panel");
			await panel.getByRole("button", { name: "Assistant settings" }).click();
			const toggleAi = panel.getByRole("switch", { name: /^No AI for / });
			await expect(toggleAi).toBeEnabled();
			if ((await toggleAi.getAttribute("aria-checked")) !== "true") {
				await toggleAi.click();
				await page.getByRole("button", { name: "Turn off AI" }).click();
			}
			await expect(toggleAi).toBeChecked();
			return panel.getByTestId("mailbox-ai-setting");
		},
	},
	{
		// The assistant panel's settings: Assistant by email turned on, showing the mailbox picker and daily limit.
		name: "2026-11-08-assistant-by-email-light",
		viewport: { width: 1280, height: 900 },
		open: async (page) => {
			await page.goto("/inbox");
			const toggle = page.getByRole("button", { name: /^(Open|Close) email assistant$/ });
			await expect(toggle).toBeVisible();
			if ((await toggle.getAttribute("aria-label")) === "Open email assistant") await toggle.click({ timeout: 45_000 });
			const panel = page.locator("#email-assistant-panel");
			await panel.getByRole("button", { name: "Assistant settings" }).click();
			const emailToggle = panel.getByRole("switch", { name: "Assistant by email" });
			await expect(emailToggle).toBeEnabled();
			if ((await emailToggle.getAttribute("aria-checked")) !== "true") await emailToggle.click();
			await expect(emailToggle).toBeChecked();
			await expect(panel.getByText("Mailbox for requests from a verified extra address")).toBeVisible();
			return panel;
		},
	},
	{
		// Admin → General: Microsoft sign-in set up in the Connected accounts card, with the redirect URI to register.
		name: "2026-11-10-microsoft-sign-in-admin-light",
		viewport: { width: 1280, height: 1100 },
		open: async (page) => {
			await saveDemoMicrosoftClient();
			await showPublicRedirectUri(page, "microsoft");
			await page.goto("/general");
			const card = page.locator("[data-connected-accounts-switch]");
			await expect(card.locator("[data-microsoft-sign-in-status]")).toContainText("On: application");
			await card.scrollIntoViewIfNeeded();
			return card;
		},
	},
	{
		// The connect dialog for an Outlook.com or Microsoft 365 account: no password field, Sign in with Microsoft.
		name: "2026-11-10-sign-in-with-microsoft-light",
		viewport: { width: 1280, height: 900 },
		open: async (page) => {
			await saveDemoMicrosoftClient();
			await page.goto("/settings/connected-accounts");
			await page.getByRole("button", { name: "Connect account" }).click();
			const dialog = page.getByRole("dialog", { name: "Connect an account" });
			await dialog.getByLabel("Email address").fill("jordan.lee@outlook.test");
			await chooseOption(dialog.locator("#external-provider"), "microsoft");
			await dialog.getByLabel("Your Kite password").fill("demo-password");
			await expect(dialog.getByRole("button", { name: "Sign in with Microsoft" })).toBeEnabled();
			return dialog;
		},
	},
	{
		// Admin → General: Google sign-in set up in the Connected accounts card, with the redirect URI to register.
		name: "2026-11-11-google-sign-in-admin-light",
		viewport: { width: 1280, height: 1000 },
		open: async (page) => {
			await saveDemoGoogleClient();
			await showPublicRedirectUri(page, "google");
			await page.goto("/general");
			const section = page.locator("[data-google-sign-in-settings]");
			await expect(section.locator("[data-google-sign-in-status]")).toContainText("On: client");
			await section.scrollIntoViewIfNeeded();
			return section;
		},
	},
	{
		// The connect dialog for a Gmail account once Google sign-in is set up: Sign in with Google, no app password.
		name: "2026-11-11-sign-in-with-google-light",
		viewport: { width: 1280, height: 900 },
		open: async (page) => {
			await saveDemoGoogleClient();
			await page.goto("/settings/connected-accounts");
			await page.getByRole("button", { name: "Connect account" }).click();
			const dialog = page.getByRole("dialog", { name: "Connect an account" });
			await dialog.getByLabel("Email address").fill("jordan.lee@gmail.com");
			await chooseOption(dialog.locator("#external-provider"), "gmail");
			await dialog.getByLabel("Your Kite password").fill("demo-password");
			await expect(dialog.getByRole("button", { name: "Sign in with Google", exact: true })).toBeEnabled();
			return dialog;
		},
	},
	{
		// The assistant panel when no AI provider is configured at all: a notice instead of a silent, broken chat.
		name: "2026-11-08-no-provider-notice-light",
		viewport: { width: 1280, height: 900 },
		open: async (page) => {
			await page.route("**/api/agent/settings?*", (route) =>
				route.fulfill({
					json: {
						settings: {
							mailboxId: "demo",
							enabled: true,
							modelId: "demo",
							autoDraftEnabled: false,
							reviewerUserId: null,
							instructions: "",
							dailyLimit: 5,
						},
						models: ["demo"],
						canManage: true,
						providerConfigured: false,
						externalProviderBlocked: false,
						providerLabel: "",
						autoReplyEnabled: false,
						reviewers: [],
					},
				}),
			);
			await page.goto("/inbox");
			const toggle = page.getByRole("button", { name: /^(Open|Close) email assistant$/ });
			await expect(toggle).toBeVisible();
			if ((await toggle.getAttribute("aria-label")) === "Open email assistant") await toggle.click({ timeout: 45_000 });
			const panel = page.locator("#email-assistant-panel");
			await expect(panel.getByTestId("no-provider-notice")).toBeVisible();
			return panel;
		},
	},
	...(["dark"] as const).map(
		(theme): Shot => ({
			// A file dragged over the floating composer: the drop target stays up while the drag is held.
			name: `2026-11-07-composer-drop-target-${theme}`,
			theme,
			viewport: { width: 1280, height: 800 },
			open: async (page) => {
				await page.goto("/inbox");
				await page.getByRole("button", { name: "Compose" }).click();
				const to = page.getByLabel("To", { exact: true });
				await to.fill("lena@contoso.test");
				await to.press("Enter");
				await page.getByLabel("Subject").fill("Agenda for Thursday");
				const body = page.getByRole("textbox", { name: "Message body" });
				await body.fill("Hi Lena, the agenda is attached.");
				const box = await body.boundingBox();
				if (!box) throw new Error("the message body has no box");
				const dragged = path.join(process.cwd(), "test-results", "agenda.pdf");
				mkdirSync(path.dirname(dragged), { recursive: true });
				writeFileSync(dragged, "%PDF-1.4\n");
				const cdp = await page.context().newCDPSession(page);
				for (const type of ["dragEnter", "dragOver"] as const) {
					await cdp.send("Input.dispatchDragEvent", {
						type,
						x: box.x + box.width / 2,
						y: box.y + box.height / 2,
						data: { items: [], files: [dragged], dragOperationsMask: 1 },
					});
				}
				await expect(page.getByText("Drop files to attach")).toBeVisible();
				return page.locator("form").filter({ has: page.getByRole("button", { name: "Close composer" }) });
			},
		}),
	),
	{
		// The mailbox tour's Screener step, as a teammate (not the owner) would see it on their first login.
		name: "2026-11-08-mailbox-tour-light",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			// Demo data has one account, the owner: the tour is for everyone else, so the shot borrows their
			// session and only pretends it is not the owner, the one thing the tour's own code checks.
			await page.route("**/api/auth/me", async (route) => {
				const response = await route.fetch();
				const body = (await response.json()) as { user: { isPrimaryAdmin: boolean } };
				body.user.isPrimaryAdmin = false;
				await route.fulfill({ response, json: body });
			});
			await page.goto("/inbox");
			const dialog = page.getByTestId("mailbox-tour");
			await expect(dialog).toBeVisible();
			await dialog.getByRole("button", { name: "Next" }).click();
			await expect(dialog.getByText("The first time someone new writes to you")).toBeVisible();
			return dialog;
		},
	},
	...(["light", "dark"] as const).flatMap((theme): Shot[] => [
		{
			// Notes on a conversation: the toolbar's Notes button with its count and the notes band above the thread,
			// one note about the whole conversation and one pinned to the first email.
			name: `2026-11-13-conversation-notes-${theme}`,
			theme,
			viewport: { width: 1280, height: 800 },
			open: openConversationNotes,
		},
		{
			// The same on a phone (375 px).
			name: `2026-11-13-conversation-notes-mobile-${theme}`,
			theme,
			viewport: { width: 375, height: 812 },
			open: openConversationNotes,
		},
	]),
	{
		// Download all: one ZIP of every attachment, next to the attachments heading.
		name: "2026-11-13-download-all-attachments-light",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: (page) => attachmentsShot(page, ATTACHMENTS_ZIP_MAIL.subject),
	},
	{
		name: "2026-11-13-download-all-attachments-dark",
		theme: "dark",
		viewport: { width: 1280, height: 800 },
		open: (page) => attachmentsShot(page, ATTACHMENTS_ZIP_MAIL.subject),
	},
	{
		// The same on a phone (375 px).
		name: "2026-11-13-download-all-attachments-mobile-light",
		theme: "light",
		viewport: { width: 375, height: 760 },
		open: (page) => attachmentsShot(page, ATTACHMENTS_ZIP_MAIL.subject),
	},
	{
		// A flagged file among them: Download all names it and asks first.
		name: "2026-11-13-download-all-attachments-flagged-light",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			const section = await openAttachmentsSection(page, ATTACHMENTS_ZIP_FLAGGED_MAIL.subject);
			await section.getByRole("button", { name: "Download all" }).click();
			const dialog = page.getByRole("alertdialog", { name: "Download flagged files?" });
			await expect(dialog).toContainText("setup.exe");
			return dialog;
		},
	},
	{
		// Write with Kite cut off twice: Details lists the output cap, how thinking was set, the tokens and the retry.
		name: "2026-11-17-write-with-kite-cut-off-light",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: openComposeCutOff,
	},
	{
		name: "2026-11-17-write-with-kite-cut-off-dark",
		theme: "dark",
		viewport: { width: 1280, height: 800 },
		open: openComposeCutOff,
	},
	{
		// Read-only shared mail in All mailboxes: the note instead of the reply box, Reply and Move turned off.
		name: "2026-11-10-read-only-shared-mail-light",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await openReadOnlyMessage(page);
			return page;
		},
	},
	{
		name: "2026-11-10-read-only-shared-mail-phone-light",
		theme: "light",
		viewport: { width: 375, height: 812 },
		open: async (page) => {
			await openReadOnlyMessage(page);
			return page;
		},
	},
	{
		// Settings → Appearance on a phone (375 px): a drop-down sits under its description instead of beside it.
		name: "2026-12-07-settings-narrow-mobile-light",
		theme: "light",
		viewport: { width: 375, height: 760 },
		open: async (page) => {
			await page.goto("/settings/appearance");
			const font = page.getByRole("combobox", { name: "Font", exact: true });
			await expect(font).toBeVisible();
			await font.evaluate((element) => element.scrollIntoView({ block: "center" }));
			return page;
		},
	},
	{
		// The new inbox design (preview): the glass list beside the rail and the start page.
		name: "2026-12-07-new-inbox-design-light",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await page.goto("/inbox?inbox=glass");
			await expect(page.locator("[data-message-row]").first()).toBeVisible();
			await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
			return page;
		},
	},
	{
		// The new design's Side by side: one lane per mailbox, each with its own count.
		name: "2026-12-08-side-by-side-mailboxes",
		theme: "light",
		viewport: { width: 1440, height: 900 },
		open: async (page) => {
			await deliverRailCountsMail();
			await page.goto("/inbox?inbox=glass&view=lanes");
			const lanes = page.getByRole("group", { name: "Mailboxes side by side" });
			await expect(lanes.locator("[data-message-row]").first()).toBeVisible();
			await expect(lanes.locator("[data-lane-count]").first()).toBeVisible();
			await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
			await page.mouse.move(0, 0);
			return page.locator(".glass-lanes-layout");
		},
	},
	{
		// Side by side's sky has clouds and no kite, which would only fly behind a lane.
		name: "2026-12-08-side-by-side-narrow-sky",
		theme: "light",
		viewport: { width: 1100, height: 760 },
		open: async (page) => {
			await deliverRailCountsMail();
			await page.goto("/inbox?inbox=glass&view=lanes");
			const lanes = page.getByRole("group", { name: "Mailboxes side by side" });
			await expect(lanes.locator("[data-message-row]").first()).toBeVisible();
			await expect(lanes.locator("[data-lane-count]").first()).toBeVisible();
			await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
			await expect(page.locator("canvas.pixel-sky")).toBeVisible();
			await page.mouse.move(0, 0);
			return page.locator("body");
		},
	},
	{
		// The new design's rail: each mailbox with its own Inbox unread, All mailboxes with theirs added up.
		name: "2026-12-08-rail-mailbox-inbox-counts",
		theme: "light",
		viewport: { width: 1440, height: 900 },
		open: async (page) => {
			await deliverRailCountsMail();
			await widenGlassRail(page);
			await page.goto("/inbox?inbox=glass");
			await expect(page.locator("[data-message-row]").first()).toBeVisible();
			await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
			const mailboxes = page.locator('[data-glass-sheet="far"]').getByRole("group", { name: "Mailboxes", exact: true });
			await expect(mailboxes.getByRole("button", { name: /^Hello\b.*unread in Inbox/ })).toBeVisible();
			await page.mouse.move(0, 0);
			return page.locator('[data-glass-sheet="far"]');
		},
	},
	{
		// The new design with the mailboxes as tabs over the list, an open message and the narrow strip.
		name: "2026-12-23-mailbox-tabs-light",
		theme: "light",
		viewport: { width: 1440, height: 860 },
		open: async (page) => {
			await deliverRailCountsMail();
			await page.goto("/inbox?inbox=glass&view=list");
			await page.getByRole("tab", { name: /^All mailboxes/ }).click();
			await expect(page.getByRole("tab", { name: /^All mailboxes/, selected: true })).toBeVisible();
			await page.getByRole("main").getByText(OPENED.subject).first().click();
			await expect(page.locator("iframe").first().contentFrame().locator("body")).not.toBeEmpty();
			await expect(page.getByRole("tab", { name: /^Hello\b.*unread$/ })).toBeVisible();
			await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
			await page.mouse.move(0, 0);
			return page;
		},
	},
	{
		// Forward beside Reply above an open email in the new design.
		name: "2026-12-23-glass-forward-button",
		theme: "light",
		viewport: { width: 1440, height: 560 },
		open: async (page) => {
			await page.goto("/inbox?inbox=glass&view=list");
			await page.getByRole("main").getByText(OPENED.subject).first().click();
			await expect(page.locator("iframe").first().contentFrame().locator("body")).not.toBeEmpty();
			await expect(
				page.locator(".glass-reader-bar").getByRole("button", { name: "Forward", exact: true }),
			).toBeVisible();
			await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
			await page.mouse.move(0, 0);
			return page.locator("[data-glass-reader]");
		},
	},
	{
		// More than one page in the new design: a starred email first, the page count and its arrows under the rows.
		name: "glass-list-pager-header",
		theme: "light",
		viewport: { width: 1440, height: 700 },
		open: async (page) => {
			await seedPagedMail("Weekly digest 3");
			await page.goto("/inbox?inbox=glass&view=list");
			await expect(page.getByRole("button", { name: "Next page" })).toBeVisible();
			await expect(page.locator("[data-message-row]").first().locator(".glass-row-starred")).toBeVisible();
			await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
			await page.mouse.move(0, 0);
			return page.locator(".glass-list[data-selection-scope]");
		},
	},
	{
		// Dark mode, every row selected: each ticked box shows its tick.
		name: "2026-12-07-dark-checkbox-tick",
		theme: "dark",
		viewport: { width: 1280, height: 620 },
		open: async (page) => {
			await page.goto("/inbox");
			await expect(page.locator("[data-message-row]").first()).toBeVisible();
			await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
			await page.getByRole("checkbox", { name: "Select all visible messages" }).click();
			await expect(page.getByText(/\d+ selected/)).toBeVisible();
			return page.locator("[data-selection-scope]").first();
		},
	},
	{
		// The new design's list at its default width: each row names its mailbox under the time.
		name: "2026-12-07-narrow-list-mailbox-marks",
		theme: "light",
		viewport: { width: 1280, height: 620 },
		open: async (page) => {
			await page.goto("/inbox?inbox=glass");
			await expect(page.locator("[data-message-row]").first()).toBeVisible();
			await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
			return page.locator("[data-selection-scope]").first();
		},
	},
	{
		// The new design on a phone: a row's ⋯ menu names the mailbox the message is in.
		name: "2026-12-07-phone-row-menu-mailbox",
		theme: "light",
		viewport: { width: 390, height: 720 },
		phone: true,
		open: async (page) => {
			await page.goto("/inbox?inbox=glass");
			await expect(page.locator("[data-message-row]").first()).toBeVisible();
			await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
			await page
				.getByRole("button", { name: /^More actions for/ })
				.first()
				.click();
			await expect(page.getByRole("dialog").locator(".row-sheet-mailbox")).toBeVisible();
			return page;
		},
	},
	{
		// The new design's reader: a conversation with its mailing-list notice and the labelled tools.
		name: "2026-12-07-new-inbox-reader-light",
		theme: "light",
		viewport: { width: 1440, height: 860 },
		open: async (page) => {
			const message = await deliverDigest();
			await page.goto(`/inbox/${message}?inbox=glass`);
			await expect(page.getByRole("region", { name: "Mailing list" })).toBeVisible();
			await expect(page.locator(".glass-reader-bar").getByRole("button", { name: /^Reply/ })).toBeVisible();
			await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
			await page.mouse.move(0, 0);
			return page;
		},
	},
	{
		// The new design's reader with its position counter beside previous and next.
		name: "2026-12-08-reader-position-counter-light",
		theme: "light",
		viewport: { width: 1440, height: 560 },
		open: async (page) => {
			await page.goto("/inbox?inbox=glass");
			await page.locator("[data-message-row]").nth(2).click();
			await expect(page.getByTestId("reader-position")).toContainText(/\d+ of \d+/);
			await expect(page.locator(".glass-reader-bar").getByRole("button", { name: /^Reply/ })).toBeVisible();
			await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
			await page.mouse.move(0, 0);
			return page;
		},
	},
	{
		// The Kite classic style in dark mode, every row selected: the ticks are dark on the lavender boxes.
		name: "2026-12-07-kite-classic-dark-tick",
		theme: "dark",
		style: "lavender",
		viewport: { width: 1280, height: 520 },
		open: async (page) => {
			await page.goto("/inbox");
			await expect(page.locator("html")).toHaveAttribute("data-style", "lavender");
			await expect(page.locator("[data-message-row]").first()).toBeVisible();
			await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
			await page.getByRole("checkbox", { name: "Select all visible messages" }).click();
			await expect(page.getByText(/\d+ selected/)).toBeVisible();
			return page.locator("[data-selection-scope]").first();
		},
	},
	{
		// The new design after its fidelity pass: the search field, the list and an open message in the larger type.
		name: "2026-12-08-glass-inbox-design",
		theme: "light",
		viewport: { width: 1440, height: 860 },
		open: async (page) => {
			await page.goto("/inbox?inbox=glass");
			await page.getByRole("main").getByText(OPENED.subject).first().click();
			await expect(page.locator(".glass-reader-bar").getByRole("button", { name: /^Reply/ })).toBeVisible();
			await expect(page.locator("iframe").first().contentFrame().locator("body")).not.toBeEmpty();
			await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
			await page.mouse.move(0, 0);
			return page;
		},
	},
	{
		// The new design composer: an address that is not complete, explained under its field.
		name: "2026-12-08-new-inbox-compose-light",
		theme: "light",
		viewport: { width: 1280, height: 780 },
		open: async (page) => {
			await page.goto("/inbox?inbox=glass");
			await expect(page.locator("[data-message-row]").first()).toBeVisible();
			await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
			await page.getByRole("button", { name: "Compose new email" }).click();
			const composer = page.getByRole("region", { name: "Compose message" });
			const to = composer.getByLabel("To", { exact: true });
			await to.fill("sofia@northwind");
			await to.press("Enter");
			await composer.getByLabel("Subject").fill("Notes from Thursday");
			await composer
				.getByRole("textbox", { name: "Message body" })
				.fill("Hi Sofia, here are the notes. The venue is booked for the 14th.");
			await composer.getByRole("button", { name: "Send", exact: true }).click();
			await expect(composer.getByRole("alert")).toBeVisible();
			await page.mouse.move(0, 0);
			return page;
		},
	},
	{
		// The composer's short row of buttons, with the formatting row opened by Aa.
		name: "2026-12-08-simpler-compose",
		theme: "light",
		viewport: { width: 1280, height: 780 },
		open: async (page) => {
			await page.route("**/api/agent/compose?*", (route) => route.fulfill({ json: { available: true } }));
			await page.goto("/inbox?inbox=glass");
			await expect(page.locator("[data-message-row]").first()).toBeVisible();
			await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
			await page.getByRole("button", { name: "Compose new email" }).click();
			const composer = page.getByRole("region", { name: "Compose message" });
			const to = composer.getByLabel("To", { exact: true });
			await to.fill("sofia@northwind.test");
			await to.press("Enter");
			await composer.getByLabel("Subject").fill("Notes from Thursday");
			await composer
				.getByRole("textbox", { name: "Message body" })
				.fill("Hi Sofia, here are the notes. The venue is booked for the 14th.");
			await composer.getByRole("button", { name: "Formatting", exact: true }).click();
			await expect(composer.getByRole("button", { name: "Write with Kite" })).toBeVisible();
			await page.mouse.move(0, 0);
			return composer;
		},
	},
	{
		// The command palette over an open email, with that email's actions listed first.
		name: "2026-12-08-palette-message-actions",
		theme: "light",
		viewport: { width: 1200, height: 800 },
		open: async (page) => {
			await page.goto("/inbox");
			await page.locator("[data-message-row]").first().getByRole("link").click();
			await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
			const search = page.getByRole("combobox", { name: "Search commands" });
			await expect(async () => {
				if (!(await search.isVisible())) await page.keyboard.press("Control+k");
				await expect(search).toBeVisible({ timeout: 1000 });
			}).toPass();
			await expect(page.getByRole("tab", { name: /^This message\b/ })).toBeVisible();
			await page.mouse.move(0, 0);
			return page;
		},
	},
	{
		// The home page as a visitor sees it, drawn like the new inbox design.
		name: "2026-12-08-glass-home-page",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await page.context().clearCookies();
			await page.goto("/#sample-launch-plan");
			await page.locator('[data-hydrated="true"]').waitFor();
			await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible();
			await expect(page.getByRole("button", { name: "Review draft" })).toBeVisible();
			await expect(page.locator(".glass-sky")).toBeAttached();
			return page;
		},
	},
	{
		// A shared folder as someone without an account sees it, on the new design's sky.
		name: "2026-12-08-glass-public-pages",
		theme: "light",
		viewport: { width: 1000, height: 440 },
		open: async (page) => {
			const api = await apiContext(STORAGE_STATE);
			const folder = await createFolder(api, "Handover");
			await uploadFile(api, "launch-plan.txt", "Launch plan", { parentId: folder.id });
			await uploadFile(api, "rollout-checklist.csv", "step,owner", { contentType: "text/csv", parentId: folder.id });
			const { token } = await createLink(api, folder.id);
			await api.dispose();
			await page.context().clearCookies();
			await page.goto(`/d/${token}`);
			await expect(page.getByRole("link", { name: "Download launch-plan.txt" })).toBeVisible();
			await expect(page.locator(".glass-sky")).toBeAttached();
			return page;
		},
	},
	{
		// One notice between the sender and the body: the unverified sender leads, the mailing list is under Why?.
		name: "2026-12-08-reader-one-notice-light",
		theme: "light",
		viewport: { width: 1440, height: 640 },
		open: async (page) => {
			await seedOneNoticeDemo();
			await page.goto("/inbox?inbox=glass");
			await page.getByRole("main").getByText(ONE_NOTICE_MAIL.subject, { exact: true }).first().click();
			await expect(page.locator("[data-reader-notice]")).toContainText("mailing list");
			await expect(page.locator("iframe").first().contentFrame().locator("body")).not.toBeEmpty();
			await expect(page.getByText(/^STEP \d/i)).toHaveCount(0);
			await page.mouse.move(0, 0);
			return page;
		},
	},
	{
		// The reader's few buttons and its More actions menu, in the new inbox design.
		name: "2026-12-08-simpler-reader-menus",
		theme: "light",
		viewport: { width: 1200, height: 640 },
		open: async (page) => {
			await page.goto("/inbox?inbox=glass");
			await page.locator("[data-message-row]").first().getByRole("link").click();
			await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
			await page.locator(".reader-toolbar").getByRole("button", { name: "More actions" }).click();
			await expect(page.getByRole("button", { name: "All commands" })).toBeVisible();
			await page.mouse.move(0, 0);
			return page;
		},
	},
	{
		// Admin → General: the inbox design new accounts start with.
		name: "2026-12-08-new-inbox-default",
		theme: "light",
		viewport: { width: 1200, height: 900 },
		open: async (page) => {
			// The answer is faked, so the capture changes nothing for the install it runs against.
			await page.route("**/api/admin/inbox-default", (route) =>
				route.fulfill({ json: { design: "glass", migrationPending: false } }),
			);
			await page.goto("/general");
			const select = page.getByRole("combobox", { name: "Default inbox design for new accounts" });
			await expect(select).toBeEnabled();
			await page.mouse.move(0, 0);
			// The innermost element holding both the card's title and its select: the card.
			return page
				.getByRole("main")
				.locator("div")
				.filter({ has: select })
				.filter({ has: page.getByText("Inbox design", { exact: true }) })
				.last();
		},
	},
	{
		// A finished export says how many of its messages are in the file as text only.
		name: "2026-12-26-export-text-only",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await page.route("**/api/export/messages?*", (route) =>
				route.fulfill({ headers: { "X-Kite-Text-Only": "3" }, body: "From MAILER-DAEMON\n" }),
			);
			await page.goto("/settings/export");
			await page.getByRole("button", { name: "Download .mbox" }).click();
			await expect(page.getByRole("main").getByRole("status")).toContainText("3 messages");
			await page.mouse.move(0, 0);
			return page.getByRole("main");
		},
	},
	{
		// Admin in the new design: its menu and cards as glass over the same sky as the mail.
		name: "2026-12-08-glass-admin",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await page.goto("/storage?inbox=glass");
			await expect(page.getByRole("heading", { level: 1, name: "Storage" })).toBeVisible();
			await expect(page.getByRole("region", { name: "Stores" }).getByRole("button", { name: "Add store" })).toBeVisible();
			await expect(page.locator(".glass-sky canvas.pixel-sky")).toBeAttached();
			await page.mouse.move(0, 0);
			return page;
		},
	},
	{
		// Drive in the new design: the folders and files on a sheet of glass, one of them chosen.
		name: "2026-12-09-glass-drive",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			const api = await apiContext(STORAGE_STATE);
			const folder = await createFolder(api, "Launch material");
			await uploadFile(api, "roadmap.txt", "Roadmap");
			await uploadFile(api, "budget.csv", "month,amount", { contentType: "text/csv" });
			await uploadFile(api, "agenda.md", "# Agenda", { contentType: "text/markdown" });
			await api.dispose();
			await page.goto("/drive?inbox=glass");
			await expect(page.locator(`[data-drive-item="${folder.name}"]`)).toBeVisible();
			await page.locator('[data-drive-item="roadmap.txt"]').getByRole("checkbox").click();
			await expect(page.locator(".glass-sky canvas.pixel-sky")).toBeAttached();
			// Ticking the file scrolled the list to it; the folders are at the top.
			await page.locator(`[data-drive-item="${folder.name}"]`).evaluate((row) => {
				for (let box = row.parentElement; box; box = box.parentElement) box.scrollTop = 0;
			});
			await page.mouse.move(0, 0);
			return page;
		},
	},
	{
		// Another tab switched the account while a message is being written here.
		name: "2026-12-23-account-switch-notice",
		theme: "light",
		viewport: { width: 1280, height: 800 },
		open: async (page) => {
			await page.goto("/inbox");
			await page.getByRole("button", { name: "Compose new email", exact: true }).click();
			await page.locator("[data-compose-sheet]").getByPlaceholder("Subject").fill("Agenda for Thursday");
			// What this tab hears when another one signs in with a second account. The server knows of none, so it is not asked.
			await page.route("**/api/auth/me*", (route) => route.abort());
			await page.evaluate(() => {
				localStorage.setItem("kite-session-user", "usr_another");
				window.dispatchEvent(new StorageEvent("storage", { key: "kite-session-user" }));
			});
			await expect(page.getByRole("alertdialog")).toBeVisible();
			await page.mouse.move(0, 0);
			return page;
		},
	},
	{
		// An earlier message of a conversation lists the picture its text does not show.
		name: "2026-12-26-inline-pictures-listed",
		theme: "light",
		viewport: { width: 1280, height: 900 },
		open: async (page) => {
			const subject = "Floor plan for the studio";
			await deliverFloorPlan(subject);
			await page.goto("/inbox");
			await page.getByRole("main").getByText(`Re: ${subject}`, { exact: true }).first().click();
			const earlier = page.getByRole("region", { name: "Earlier messages in this conversation" });
			await earlier.getByRole("button", { name: /Noor de Wit/ }).click();
			await expect(earlier.locator("[data-attachment-chip]")).toHaveText(/floor-plan\.png/);
			await expect(page.frameLocator('iframe[title="Message body"]').first().getByRole("img")).toBeVisible();
			await page.mouse.move(0, 0);
			return earlier;
		},
	},
];

/** A two-message conversation whose first mail draws a signature logo and carries a floor plan its text does not show. */
async function deliverFloorPlan(subject: string): Promise<void> {
	const logo = await sharp(
		Buffer.from(
			'<svg xmlns="http://www.w3.org/2000/svg" width="150" height="36"><rect width="150" height="36" rx="6" fill="#2f6f6a"/><text x="75" y="24" font-family="sans-serif" font-size="16" font-weight="700" fill="#fff" text-anchor="middle">Field Studio</text></svg>',
		),
	)
		.png()
		.toBuffer();
	const picture = (filename: string, contentId: string) => ({
		filename,
		contentType: "image/png",
		content: logo,
		disposition: "inline" as const,
		contentId,
	});
	const api = await apiContext(STORAGE_STATE);
	const first = `<floor-plan-${Date.now()}@fieldstudio.test>`;
	const from = `"Noor de Wit" <noor@fieldstudio.test>`;
	await deliverInbound(api, {
		from,
		to: SUPPORT_ADDRESS,
		subject,
		messageId: first,
		html: '<p>Hi, here is the floor plan for the new studio. The desks are along the window side.</p><p>Noor</p><img src="cid:logo@fieldstudio.test" alt="Field Studio">',
		related: true,
		attachments: [picture("logo.png", "logo@fieldstudio.test"), picture("floor-plan.png", "plan@fieldstudio.test")],
	});
	await deliverInbound(api, {
		from,
		to: SUPPORT_ADDRESS,
		subject: `Re: ${subject}`,
		inReplyTo: first,
		text: "Did the plan come through? Let me know if the meeting corner works for you.",
	});
	await api.dispose();
}

/** Opens a "Download all" demo mail and returns its attachments section. */
async function openAttachmentsSection(page: Page, subject: string): Promise<Locator> {
	await seedAttachmentsZipMail();
	await page.goto("/inbox");
	await page.getByRole("main").getByText(subject, { exact: true }).first().click();
	await expect(page.getByRole("heading", { level: 1, name: subject })).toBeVisible();
	const section = page
		.getByRole("heading", { level: 2, name: /^Attachments \(/ })
		.locator("xpath=ancestor::section[1]");
	await expect(section.getByRole("button", { name: "Download all" })).toBeVisible();
	await expect(section).toBeVisible();
	return section;
}

/** The open message's body and attachments: the part of the reader the "Download all" shots crop to. */
async function attachmentsShot(page: Page, subject: string): Promise<Locator> {
	const section = await openAttachmentsSection(page, subject);
	await section.scrollIntoViewIfNeeded();
	return page.locator("article").filter({ has: section }).first();
}

/** A message in the demo Team mailbox, delivered once, that the read-only shots open. */
const READ_ONLY_SUBJECT = "Shift handover for the weekend";

/**
 * Opens the read-only shot's message in All mailboxes. Demo data has one account, the owner, who has full access
 * to every mailbox: the shot borrows that session and only marks the Team mailbox read-only in the mailbox list,
 * which is all the reader's buttons look at (the server refuses the same actions for a real read-only share).
 */
/** A two-message conversation from an invented mailing list; answers with the newest message's id. */
async function deliverDigest(): Promise<string> {
	const api = await apiContext(STORAGE_STATE);
	const first = `<digest-1-${Date.now()}@northwind.test>`;
	const mail = {
		from: `"Open Source Weekly" <digest@northwind.test>`,
		to: SUPPORT_ADDRESS,
		headers: {
			"List-Id": "Open Source Weekly <weekly.northwind.test>",
			"List-Unsubscribe": "<https://northwind.test/leave>",
		},
	};
	await deliverInbound(api, {
		...mail,
		subject: "Self-hosting notes",
		messageId: first,
		text: "Last week: how to check that a backup can be restored.",
	});
	const latest = await deliverInbound(api, {
		...mail,
		subject: "Re: Self-hosting notes",
		inReplyTo: first,
		text: "This week: moving a mail domain without losing a message.\n\nLower the TTL on your MX records a day before the move, keep the old server accepting mail until the new one answers, and check the sending records twice.",
	});
	// Read already: a cold dev server can leave the reader's own first "mark as read" unanswered, and the shot waits.
	const read = await api.post("/api/messages/bulk", { data: { messageIds: [latest.id], action: "read" } });
	expect(read.ok(), await read.text()).toBe(true);
	await api.dispose();
	return latest.id;
}

async function openReadOnlyMessage(page: Page): Promise<void> {
	const api = await apiContext(STORAGE_STATE);
	const found = await api.get(`/api/messages?${new URLSearchParams({ q: READ_ONLY_SUBJECT, limit: "1" })}`);
	const { messages } = (await found.json()) as { messages: { id: string }[] };
	if (!messages[0]) {
		const { mailboxes } = (await (await api.get("/api/mailboxes")).json()) as {
			mailboxes: { id: string; localPart: string }[];
		};
		// A new sender would wait in the Team mailbox's Screener instead of reaching its Inbox.
		await turnScreenerOff(api, mailboxes.find((mailbox) => mailbox.localPart === "team")!.id);
	}
	const message =
		messages[0] ??
		(await deliverInbound(api, {
			from: `"Priya Raman" <priya@acme.test>`,
			to: `"Team" <team@${SUPPORT_ADDRESS.split("@")[1]}>`,
			subject: READ_ONLY_SUBJECT,
			text: "Hi team, Tom covers the queue on Saturday and I take Sunday. The two open escalations are in the shared notes.",
		}));
	await api.dispose();
	await page.route("**/api/mailboxes", async (route) => {
		const response = await route.fetch();
		const body = (await response.json()) as { mailboxes: { localPart: string; permission?: string }[] };
		for (const mailbox of body.mailboxes) if (mailbox.localPart === "team") mailbox.permission = "read_only";
		await route.fulfill({ response, json: body });
	});
	await page.addInitScript(() => localStorage.setItem("kite-all-mailboxes", "true"));
	await page.goto(`/inbox/${message.id}`);
	await expect(page.getByRole("heading", { level: 1, name: READ_ONLY_SUBJECT })).toBeVisible();
	await expect(page.getByText("You can read this shared mailbox but not reply or forward from it.")).toBeVisible();
}

/** Unread mail in the demo's Hello and Team mailboxes, so the rail has a count beside each; delivered once. */
async function deliverRailCountsMail() {
	const api = await apiContext(STORAGE_STATE);
	const mail = [
		["hello", "Priya Raman <priya@acme.test>", "Welcome pack for new customers"],
		["hello", "Wingtip Toys <orders@wingtip.test>", "Partnership enquiry"],
		["team", "Tom Okafor <tom@adventure-works.test>", "Rota for the long weekend"],
	] as const;
	const { mailboxes } = (await (await api.get("/api/mailboxes")).json()) as {
		mailboxes: { id: string; localPart: string }[];
	};
	// Straight into the Inbox, not held for the Screener.
	for (const box of mailboxes.filter((item) => item.localPart === "hello" || item.localPart === "team"))
		await turnScreenerOff(api, box.id);
	for (const [localPart, from, subject] of mail) {
		const found = await api.get(`/api/messages?${new URLSearchParams({ q: subject, limit: "1" })}`);
		if (((await found.json()) as { messages: unknown[] }).messages.length > 0) continue;
		await deliverInbound(api, { from, to: `${localPart}@${DOMAIN}`, subject, text: `${subject}.` });
	}
	await api.dispose();
}

async function openPage(browser: Browser, { theme = "light", viewport, phone, style }: Shot) {
	const context = await browser.newContext({
		storageState: STORAGE_STATE,
		viewport: viewport ?? { width: 1280, height: 800 },
		colorScheme: theme,
		...(phone ? { isMobile: true, hasTouch: true } : {}),
	});
	// One script for both: Playwright does not define the order of several.
	await context.addInitScript(
		([nextTheme, nextStyle]) => {
			if (nextStyle) localStorage.setItem("kite-style", nextStyle);
			else localStorage.removeItem("kite-style");
			localStorage.setItem("kite-theme", nextTheme);
		},
		[theme, style ?? ""] as const,
	);
	return context.newPage();
}

/** WebP at the best quality that stays under the size limit, at most MAX_WIDTH wide. */
async function toWebp(png: Buffer): Promise<Buffer> {
	for (const quality of [82, 74, 66, 58, 50]) {
		const webp = await sharp(png).resize({ width: MAX_WIDTH, withoutEnlargement: true }).webp({ quality }).toBuffer();
		if (webp.length <= MAX_BYTES) return webp;
	}
	throw new Error("The screenshot does not fit in 200 KB; crop it to the relevant part");
}

test.describe("changelog screenshots", () => {
	test.skip(!RECORD, "Set KITE_CHANGELOG_SHOTS=1 (npm run changelog:screenshot) to take them");
	test.beforeAll(seedDemoData);
	test.afterAll(async () => {
		await demoImap?.close();
		demoImap = null;
		await demoGmail?.close();
		demoGmail = null;
		await demoModel?.restore();
		await demoModel?.fake.close();
		demoModel = null;
		await demoTwoWay?.close();
		demoTwoWay = null;
		await demoMicrosoft?.close();
		demoMicrosoft = null;
		await demoGoogle?.close();
		demoGoogle = null;
		await demoWebdav?.close();
		demoWebdav = null;
	});

	for (const shot of SHOTS) {
		test(shot.name, async ({ browser }) => {
			const page = await openPage(browser, shot);
			const target = await shot.open(page);
			await page.waitForLoadState("networkidle");
			await page.evaluate(() => document.fonts.ready);
			const png = await target.screenshot({ animations: "disabled", caret: "hide" });
			mkdirSync(OUT_DIR, { recursive: true });
			writeFileSync(path.join(OUT_DIR, `${shot.name}.webp`), await toWebp(png));
			await page.context().close();
		});
	}
});
