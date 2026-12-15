import type { Page } from "@playwright/test";
import { seedDemoData } from "./demo-data";

// What the Settings shots show. Every name, address and domain is invented (.test is reserved for documentation).
// The lists are answered in the browser, so two runs draw the same page and nothing is written to the account.

const WHEN = "2026-11-02T09:30:00.000Z";

const accounts = {
	accounts: [
		account("work", "Work mail", "alex@northwind.test", "Fastmail", "active", null),
		account("old", "Old address", "alex@tidewater.test", "Other (IMAP)", "auth_failed", "The password was refused."),
	],
	refusal: null,
	refusalText: null,
	presets: [
		{
			id: "fastmail",
			label: "Fastmail",
			imap: { host: "imap.fastmail.test", port: 993, security: "tls" },
			smtp: { host: "smtp.fastmail.test", port: 465, security: "tls" },
			passwordSignIn: true,
			passwordHelp: "An app password from the provider's security settings.",
		},
		{
			id: "other",
			label: "Other (IMAP)",
			imap: { host: "", port: 993, security: "tls" },
			smtp: { host: "", port: 465, security: "tls" },
			passwordSignIn: true,
			passwordHelp: "The account's password.",
		},
	],
	oauth: { microsoft: false, google: false },
	migrationPending: false,
};

function account(id: string, label: string, address: string, presetLabel: string, status: string, error: string | null) {
	return {
		id,
		label,
		address,
		displayName: "Alex Rivera",
		preset: presetLabel === "Fastmail" ? "fastmail" : "other",
		presetLabel,
		mailboxId: "",
		imap: { host: "imap.northwind.test", port: 993, security: "tls" },
		smtp: { host: "smtp.northwind.test", port: 465, security: "tls" },
		username: address,
		authKind: "password",
		status,
		statusReason: null,
		lastError: error,
		hasPassword: true,
		sync: {
			enabled: true,
			intervalMinutes: 5,
			lastSuccessAt: WHEN,
			nextSyncAt: error ? null : WHEN,
			failures: error ? 1 : 0,
			problem: null,
			running: false,
			junk: false,
		},
		sending: { enabled: true, appendSent: true, providerSavesSent: false, verified: !error, block: null },
		identities: [],
		authRecheck: null,
		createdAt: WHEN,
		updatedAt: WHEN,
	};
}

function job(id: string, label: string, status: string, processed: number, total: number, lastError: string | null) {
	return {
		id,
		mailboxId: "",
		label,
		folder: "INBOX",
		host: "imap.northwind.test",
		username: "alex@northwind.test",
		status,
		total,
		processed,
		imported: processed - 12,
		skipped: 12,
		lastError,
		attempts: 1,
		errors: [],
		createdAt: WHEN,
		updatedAt: WHEN,
		startedAt: null,
		finishedAt: null,
		scope: "folder",
		pauseReason: status === "paused" ? "user" : null,
		folders: [],
	};
}

const jobs = [
	job("job-paused", "Archive from 2025", "paused", 420, 1200, null),
	job("job-done", "Old inbox", "completed", 318, 318, null),
	job("job-failed", "Newsletters", "failed", 40, 200, "The server closed the connection."),
];

const rule = (id: string, matchValue: string, action: string, matchField = "email") => ({
	id,
	pattern: matchValue,
	matchField,
	matchOperator: "contains",
	matchValue,
	action,
	folderId: null,
	priority: 10,
});

const domainRule = (id: string, name: string, action: string, matchValue: string, enabled: boolean) => ({
	id,
	domainId: "",
	name,
	enabled,
	matchField: action === "reject" ? "sender" : "recipient",
	matchOperator: "contains",
	matchValue,
	action,
	mailboxId: null,
	forwardTo: action === "forward" ? "team@northwind.test" : null,
	keepCopy: true,
	rejectReason: null,
	priority: 10,
	matchCount: 4,
	lastMatchedAt: null,
});

const apiKey = (id: string, name: string, kind: "legacy" | "mcp", scopes: string[]) => ({
	id,
	name,
	prefix: `ep_demo_${id}`,
	kind,
	scopes: JSON.stringify(scopes),
	mailboxIds: [],
	mailboxScopeEnabled: false,
	createdAt: WHEN,
	lastUsedAt: id === "a1" ? WHEN : null,
});

const lists: Record<string, unknown> = {
	"/api/external-accounts": accounts,
	"/api/import/jobs": { jobs },
	"/api/routing-rules": {
		rules: [rule("r1", "invoices@fabrikam.test", "trash"), rule("r2", "win a prize", "spam", "title")],
	},
	"/api/routing-rules/domain": {
		rules: [
			domainRule("d1", "Block the lottery", "reject", "lottery.test", true),
			domainRule("d2", "Sales to the team", "forward", "sales", false),
		],
		mailboxes: [],
	},
	"/api/api-keys": {
		apiKeys: [apiKey("a1", "Backup script", "legacy", ["read", "send"]), apiKey("a2", "Research agent", "mcp", ["read"])],
	},
	"/api/oauth/grants": {
		apps: [
			{
				id: "g1",
				clientName: "Desk assistant",
				redirectHost: "assistant.northwind.test",
				scopes: ["read"],
				mailboxIds: [],
				createdAt: WHEN,
				lastUsedAt: null,
			},
		],
	},
	"/api/suppressions": {
		suppressions: [
			{
				id: "s1",
				address: "gone@tidewater.test",
				reason: "bounce",
				detail: "550 5.1.1 No such user",
				reportCount: 2,
				createdAt: WHEN,
				updatedAt: WHEN,
			},
			{
				id: "s2",
				address: "nomore@northwind.test",
				reason: "complaint",
				detail: null,
				reportCount: 1,
				createdAt: WHEN,
				updatedAt: WHEN,
			},
		],
	},
};

export async function seedSettingsData() {
	await seedDemoData();
}

/** Answers the lists' GET requests with the demo data; everything else reaches the server. */
export async function mockSettingsData(page: Page) {
	await page.route("**/api/admin/alerts/active", (route) =>
		route.fulfill({ json: { enabled: false, alerts: [], signature: null } }),
	);
	await page.route(
		(url) => url.pathname in lists,
		(route, request) =>
			request.method() === "GET"
				? route.fulfill({ json: lists[new URL(request.url()).pathname] })
				: route.fallback(),
	);
}
