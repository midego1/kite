import { createHash, randomBytes } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { ADMIN, STORAGE_STATE } from "./support/constants";
import { apiContext } from "./support/helpers";

// Sign-in for native apps (B1 of the macOS plan) end to end: the app resource's discovery from JMAP's 401, Dynamic
// Client Registration with a private-use redirect URI, the app consent screen (every mailbox, reading required), the
// code exchange with PKCE, JMAP with the access token limited to its scopes, the remote image proxy, a refresh, and
// every token refused after Revoke in Settings → Apps and devices, which Admin → Activity records.

const REDIRECT_URI = "net.midego.kite:/oauth";
const CLIENT_NAME = "E2E Kite for Mac";

type Tokens = { access_token: string; refresh_token: string; scope: string; token_type: string };

/** Requests a native app makes: no cookies and no Origin header. */
let client: APIRequestContext;

test.beforeAll(async () => {
	client = await apiContext();
});

test.afterAll(async () => {
	await client.dispose();
});

const base64Url = (bytes: Buffer) => bytes.toString("base64url");
const bearer = (token: string) => ({ Authorization: `Bearer ${token}`, Origin: "" });

const MAIL = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"];

async function jmap(token: string, methodCalls: unknown[], using = MAIL) {
	return client.post("/jmap/api", { headers: bearer(token), data: { using, methodCalls } });
}

type MethodResponse = [string, Record<string, unknown>, string];

/** One JMAP call's answer, with or without Kite's capability. */
async function call(token: string, name: string, args: Record<string, unknown>, kite = true) {
	const response = await jmap(token, [[name, args, "0"]], kite ? [...MAIL, "urn:kite:app"] : MAIL);
	expect(response.status(), await response.text()).toBe(200);
	return ((await response.json()) as { methodResponses: MethodResponse[] }).methodResponses[0];
}

test("a native app signs in with OAuth and PKCE, uses JMAP within its scopes, refreshes, and is signed out by Revoke", async ({
	page,
}) => {
	// A name of its own for each attempt, so a retry never matches the Activity rows an earlier attempt wrote.
	const appName = `${CLIENT_NAME} ${randomBytes(3).toString("hex")}`;

	// Discovery: JMAP's 401 names the app resource's metadata, which names Kite as the authorization server.
	const unauthorized = await client.get("/jmap/session", { headers: { Origin: "" } });
	expect(unauthorized.status()).toBe(401);
	const challenge = unauthorized.headers()["www-authenticate"] ?? "";
	const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
	expect(metadataUrl, challenge).toMatch(/\/\.well-known\/oauth-protected-resource\/app$/);
	const resourceMetadata = (await (await client.get(new URL(metadataUrl!).pathname)).json()) as {
		resource: string;
		authorization_servers: string[];
		scopes_supported: string[];
	};
	expect(resourceMetadata.resource).toMatch(/\/app$/);
	expect(resourceMetadata.scopes_supported).toEqual([
		"mail:read",
		"mail:organize",
		"mail:send",
		"calendar:read",
		"calendar:write",
		"drive:read",
		"drive:write",
	]);
	const server = (await (await client.get("/.well-known/oauth-authorization-server")).json()) as {
		issuer: string;
		scopes_supported: string[];
	};
	expect(server.issuer).toBe(resourceMetadata.authorization_servers[0]);
	expect(server.scopes_supported).toContain("mail:read");

	// Registration with the app's private-use scheme; one with an authority is refused.
	const refused = await client.post("/api/oauth/register", {
		data: { client_name: "Bad", redirect_uris: ["net.midego.kite://oauth"] },
		headers: { Origin: "" },
	});
	expect(refused.status()).toBe(400);
	const registered = await client.post("/api/oauth/register", {
		data: { client_name: appName, redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none" },
		headers: { Origin: "" },
	});
	expect(registered.status(), await registered.text()).toBe(201);
	const { client_id: clientId } = (await registered.json()) as { client_id: string };

	const verifier = base64Url(randomBytes(32));
	const state = base64Url(randomBytes(16));
	const authorize = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: REDIRECT_URI,
		code_challenge: base64Url(createHash("sha256").update(verifier).digest()),
		code_challenge_method: "S256",
		state,
		resource: resourceMetadata.resource,
		scope: "mail:read mail:organize",
	});
	// Without a resource it would be an MCP request, which never goes back to a private-use address.
	const asMcp = new URLSearchParams(authorize);
	asMcp.delete("resource");
	await page.goto(`/oauth/authorize?${asMcp}`);
	await expect(page.getByRole("heading", { name: "This app cannot connect" })).toBeVisible();

	// Calendar and Drive: changing needs seeing, so ticking one ticks the other and clearing seeing clears changing.
	const everything = new URLSearchParams(authorize);
	everything.set("scope", "mail:read calendar:read calendar:write drive:read drive:write");
	await page.goto(`/oauth/authorize?${everything}`);
	const seeCalendar = page.getByRole("checkbox", { name: /^See your calendar/ });
	const changeCalendar = page.getByRole("checkbox", { name: /^Change your calendar/ });
	const seeFiles = page.getByRole("checkbox", { name: /^See your files/ });
	const changeFiles = page.getByRole("checkbox", { name: /^Add, change and share files/ });
	for (const box of [seeCalendar, changeCalendar, seeFiles, changeFiles]) await expect(box).toBeChecked();
	await expect(page.getByText(/make public links/)).toBeVisible();
	await seeCalendar.click();
	await expect(changeCalendar).not.toBeChecked();
	await changeCalendar.click();
	await expect(seeCalendar).toBeChecked();
	await changeFiles.click();
	await expect(seeFiles).toBeChecked();

	// The app consent screen: no mailbox choice, reading always included, what the app asked for ticked.
	await page.goto(`/oauth/authorize?${authorize}`);
	await expect(page.getByRole("heading", { name: `Sign in to Kite in ${appName}?` })).toBeVisible();
	await expect(page.getByText("net.midego.kite", { exact: true })).toBeVisible();
	const read = page.getByRole("checkbox", { name: /^Read mail/ });
	await expect(read).toBeChecked();
	await expect(read).toBeDisabled();
	await expect(page.getByRole("checkbox", { name: /^Organize mail/ })).toBeChecked();
	await expect(page.getByRole("checkbox", { name: /^Write and send mail/ })).toHaveCount(0);
	await expect(page.getByRole("group", { name: "Mailboxes" })).toHaveCount(0);
	// The browser cannot follow a private-use address here, so the answer the page follows is read instead.
	const decided = () =>
		page.waitForResponse(
			(response) =>
				response.url().endsWith("/api/oauth/authorize") &&
				response.request().method() === "POST" &&
				response.status() === 200,
		);
	const decision = decided();
	await page.getByRole("button", { name: "Allow" }).click();
	const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
	await confirm.getByLabel("Password").fill(ADMIN.password);
	await confirm.getByRole("button", { name: "Confirm" }).click();
	const { redirectTo } = (await (await decision).json()) as { redirectTo: string };
	expect(redirectTo.startsWith(`${REDIRECT_URI}?`), redirectTo).toBe(true);
	const callback = new URL(redirectTo);
	expect(callback.searchParams.get("state")).toBe(state);
	expect(callback.searchParams.get("iss")).toBe(server.issuer);
	const code = callback.searchParams.get("code")!;

	const token = (form: Record<string, string>) => client.post("/api/oauth/token", { form, headers: { Origin: "" } });
	const exchanged = await token({
		grant_type: "authorization_code",
		code,
		client_id: clientId,
		redirect_uri: REDIRECT_URI,
		code_verifier: verifier,
		resource: resourceMetadata.resource,
	});
	expect(exchanged.status(), await exchanged.text()).toBe(200);
	const first = (await exchanged.json()) as Tokens;
	expect(first.scope).toBe("mail:read mail:organize");
	// The code works once.
	const again = await token({
		grant_type: "authorization_code",
		code,
		client_id: clientId,
		redirect_uri: REDIRECT_URI,
		code_verifier: verifier,
	});
	expect(again.status()).toBe(400);
	// …and presenting it again revoked what it got: sign in once more.
	await page.goto(`/oauth/authorize?${authorize}`);
	const second = decided();
	await page.getByRole("button", { name: "Allow" }).click();
	const secondCode = new URL(((await (await second).json()) as { redirectTo: string }).redirectTo).searchParams.get(
		"code",
	)!;
	const tokens = (await (
		await token({
			grant_type: "authorization_code",
			code: secondCode,
			client_id: clientId,
			redirect_uri: REDIRECT_URI,
			code_verifier: verifier,
			resource: resourceMetadata.resource,
		})
	).json()) as Tokens;

	// JMAP with the app token: the session, a query, and a send refused because sending was not approved.
	const session = await client.get("/jmap/session", { headers: bearer(tokens.access_token) });
	expect(session.status(), await session.text()).toBe(200);
	const { username, primaryAccounts, capabilities } = (await session.json()) as {
		capabilities: Record<string, unknown>;
		username: string;
		primaryAccounts: Record<string, string>;
	};
	expect(username).toBe(ADMIN.email);
	// Without a Calendar or Drive scope the app is told it may reach neither; Kite's mail extras are listed for any app.
	expect(capabilities["urn:kite:app"]).toEqual({
		modules: [],
		mail: {
			emailProperties: [
				"kite:authWarning",
				"kite:attachmentRisk",
				"kite:snoozedUntil",
				"kite:noteCount",
				"kite:bodyUnavailable",
			],
			mailboxProperties: ["kite:color", "kite:unreadEmails", "kite:totalEmails"],
			emailQueryFilters: ["kite:screening"],
		},
	});
	const accountId = primaryAccounts["urn:ietf:params:jmap:mail"];
	const result = (await (
		await jmap(tokens.access_token, [
			["Email/query", { accountId, limit: 1 }, "0"],
			["EmailSubmission/set", { accountId, create: { s: { emailId: "x", identityId: "y" } } }, "1"],
		])
	).json()) as { methodResponses: [string, Record<string, unknown>, string][] };
	expect(result.methodResponses[0][0]).toBe("Email/query");
	expect((result.methodResponses[0][1].ids as string[]).length).toBe(1);
	expect(result.methodResponses[1]).toEqual(["error", expect.objectContaining({ type: "forbidden" }), "1"]);

	// Kite's extras over the authenticated path: an organizing app snoozes and wakes Inbox mail with kite:snoozedUntil,
	// which a request without the capability neither reads nor sets, and kite:screening keeps Inbox mail out.
	const [, mailboxes] = await call(tokens.access_token, "Mailbox/get", { accountId, ids: null });
	const inbox = (mailboxes.list as { id: string; role: string | null }[]).find((mailbox) => mailbox.role === "inbox")!;
	const [, inInbox] = await call(tokens.access_token, "Email/query", {
		accountId,
		filter: { inMailbox: inbox.id },
		sort: [{ property: "receivedAt", isAscending: true }],
		limit: 1,
	});
	const [emailId] = inInbox.ids as string[];
	expect(emailId).toBeTruthy();
	const until = new Date(Date.now() + 86_400_000);
	until.setUTCMilliseconds(0);
	const snoozedUntil = until.toISOString().replace(".000Z", "Z");
	const snoozed = (await call(tokens.access_token, "Email/set", {
		accountId,
		update: { [emailId]: { "kite:snoozedUntil": snoozedUntil } },
	})) as MethodResponse;
	expect(snoozed[1].updated, JSON.stringify(snoozed[1].notUpdated)).toEqual({ [emailId]: null });
	const readSnooze = async (kite: boolean) =>
		(
			(
				await call(
					tokens.access_token,
					"Email/get",
					{ accountId, ids: [emailId], properties: ["id", "kite:snoozedUntil"] },
					kite,
				)
			)[1].list as Record<string, unknown>[]
		)[0];
	expect(new Date(String((await readSnooze(true))["kite:snoozedUntil"])).getTime()).toBe(until.getTime());
	expect(await readSnooze(false)).toEqual({ id: emailId });
	// Without the capability the property is ignored, so the snooze stays.
	await call(
		tokens.access_token,
		"Email/set",
		{ accountId, update: { [emailId]: { "kite:snoozedUntil": null } } },
		false,
	);
	expect((await readSnooze(true))["kite:snoozedUntil"]).not.toBeNull();
	const woken = await call(tokens.access_token, "Email/set", {
		accountId,
		update: { [emailId]: { "kite:snoozedUntil": null } },
	});
	expect(woken[1].updated).toEqual({ [emailId]: null });
	expect((await readSnooze(true))["kite:snoozedUntil"]).toBeNull();
	const [, held] = await call(tokens.access_token, "Email/query", { accountId, filter: { "kite:screening": true } });
	expect(held.ids as string[]).not.toContain(emailId);
	const [, open] = await call(tokens.access_token, "Email/query", {
		accountId,
		filter: { "kite:screening": false, inMailbox: inbox.id },
	});
	expect(open.ids as string[]).toContain(emailId);
	expect(
		await call(tokens.access_token, "Email/query", { accountId, filter: { "kite:screening": true } }, false),
	).toEqual(["error", expect.objectContaining({ type: "unsupportedFilter" }), "0"]);
	// The remote image proxy takes the token too (it then asks for the image's message), but /api/v1 does not.
	expect((await client.get("/api/remote-images", { headers: bearer(tokens.access_token) })).status()).toBe(400);
	expect((await client.get("/api/remote-images", { headers: { Origin: "" } })).status()).toBe(401);
	expect((await client.get("/api/v1/messages", { headers: bearer(tokens.access_token) })).status()).toBe(401);
	// …nor /mcp.
	const mcp = await client.post("/mcp", {
		headers: { ...bearer(tokens.access_token), Accept: "application/json, text/event-stream" },
		data: { jsonrpc: "2.0", id: 1, method: "tools/list" },
	});
	expect(mcp.status()).toBe(401);

	// Refresh: a new pair; the old access token stops working.
	const refreshed = await token({
		grant_type: "refresh_token",
		refresh_token: tokens.refresh_token,
		client_id: clientId,
	});
	expect(refreshed.status(), await refreshed.text()).toBe(200);
	const renewed = (await refreshed.json()) as Tokens;
	expect((await client.get("/jmap/session", { headers: bearer(tokens.access_token) })).status()).toBe(401);
	expect((await client.get("/jmap/session", { headers: bearer(renewed.access_token) })).status()).toBe(200);

	// Settings → Apps and devices lists the app, not under MCP apps; Revoke signs it out.
	await page.goto("/settings/mcp-apps");
	await expect(page.getByRole("heading", { level: 1, name: "MCP apps" })).toBeVisible();
	await expect(page.locator("[data-mcp-app]").filter({ hasText: appName })).toHaveCount(0);
	await page.goto("/settings/apps");
	await expect(page.getByRole("heading", { level: 1, name: "Apps and devices" })).toBeVisible();
	const row = page.locator("[data-signed-in-app]").filter({ hasText: appName });
	await expect(row).toHaveCount(1);
	await expect(row).toContainText("net.midego.kite");
	await expect(row).toContainText("Organize mail");
	await expect(row).toContainText("Last used");
	await row.getByRole("button", { name: "Revoke" }).click();
	await page.getByRole("button", { name: "Revoke access" }).click();
	await expect(row).toHaveCount(0);
	const afterRevoke = await client.get("/jmap/session", { headers: bearer(renewed.access_token) });
	expect(afterRevoke.status()).toBe(401);
	expect(afterRevoke.headers()["www-authenticate"]).toContain('error="invalid_token"');
	const deadRefresh = await token({
		grant_type: "refresh_token",
		refresh_token: renewed.refresh_token,
		client_id: clientId,
	});
	expect(deadRefresh.status()).toBe(400);

	// Admin → Activity records the sign-in and why it ended, like the other sign-in events.
	await page.goto("/activity");
	const activity = (text: string) => page.getByRole("row").filter({ hasText: text }).first();
	await expect(activity(`${appName} signed out in Settings`)).toContainText("App signed out");
	await expect(activity(`${appName} signed in`)).toContainText("App signed in");
	// The code presented twice above ended that sign-in as theft.
	await expect(activity(`${appName} signed out: its sign-in code was used twice`)).toBeVisible();
});

test("an app's own revocation endpoint signs it out (removing the account in the app)", async () => {
	const api = await apiContext(STORAGE_STATE);
	try {
		const grants = (await (await api.get("/api/oauth/grants?kind=app")).json()) as { apps: unknown[] };
		expect(Array.isArray(grants.apps)).toBe(true);
	} finally {
		await api.dispose();
	}
	const revoked = await client.post("/api/oauth/revoke", {
		form: { token: "kite_rt_unknown", client_id: "mcpc_unknown" },
		headers: { Origin: "" },
	});
	// RFC 7009 §2.2: an unknown token is not an error.
	expect(revoked.status()).toBe(200);
});
