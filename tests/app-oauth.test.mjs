import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import bcrypt from "bcryptjs";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

/**
 * Sign-in for native apps (B1 of the macOS plan): OAuth 2.1 with PKCE bound to the app resource (`/app`), private-use
 * redirect URIs (RFC 8252 §7.1) and which resource accepts which redirect, the authorization request choosing its
 * resource, PKCE and single-use codes, token expiry, refresh and revocation, the audience binding in both directions
 * (app tokens never reach `/mcp`, MCP tokens never reach JMAP), app grants that cover every readable mailbox, a
 * password change signing apps out, the app scopes enforced per JMAP method and object, the route guard, and (B8) the
 * Calendar and Drive scopes, where writing needs reading, with the `urn:kite:app` capability naming the modules.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDir = join(root, "drizzle/migrations");
const bundleDirectory = makeBundleDirectory("kite-app-oauth-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export * from "./src/lib/mcp/oauth/utils.ts";
			export * from "./src/lib/mcp/oauth/service.ts";
			export { deleteGrant, listGrants } from "./src/lib/mcp/oauth/store.ts";
			export { revokeGrant } from "./src/lib/mcp/oauth/audit.ts";
			export { readAuthorization } from "./src/lib/mcp/oauth/consent.ts";
			export { OAUTH_SERVER_SCOPES, OAUTH_SUPPORTED_SCOPES } from "./src/lib/mcp/oauth/http.ts";
			export { authenticateMcpRequest } from "./src/lib/mcp/auth.ts";
			export { authenticateApiKeyValue } from "./src/lib/api/key-auth.ts";
			export { authenticateAppToken } from "./src/lib/api/app-token.ts";
			export { requireSessionOrAppUser } from "./src/lib/api/auth.ts";
			export { handleJmapRequest } from "./src/lib/jmap/handler.ts";
			export { jmapMethodRefusal, jmapSendsAsConnected } from "./src/lib/jmap/app-scope-utils.ts";
			export { setPasswordAndEndAccess } from "./src/lib/auth/session.ts";
			export { appComposeFacts, appModulesSurface, appScopesReachModules, KITE_APP_CAPABILITY, withAppCompose } from "./src/lib/jmap/module-utils.ts";
			export { draftHeaders, submissionConfirmedSuppressed } from "./src/lib/jmap/compose-utils.ts";
			export { clearModuleStateCache } from "./src/lib/modules/state.ts";
			export { appScopeOption, toggledAppScope, APP_SCOPE_READ_FOR_WRITE } from "./src/components/oauth/app-scope-utils.ts";
		`,
		resolveDir: root,
		sourcefile: "app-oauth-entry.ts",
	},
	outfile: join(bundleDirectory, "entry.mjs"),
	bundle: true,
	sourcemap: "inline",
	absWorkingDir: root,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: {
		"next/headers": "next/headers.js",
		"next/server": "next/server.js",
		"cloudflare:workers": "./server/runtime/cloudflare-workers.ts",
	},
	logLevel: "silent",
});
const m = await import(pathToFileURL(join(bundleDirectory, "entry.mjs")).href);

const ISSUER = "https://kite.test";
const APP = `${ISSUER}/app`;
const MCP = `${ISSUER}/mcp`;
const REDIRECT = "net.midego.kite:/oauth";
const LOOPBACK = "http://127.0.0.1:43123/callback";
// RFC 7636 Appendix B.
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const ALL = ["mail:read", "mail:organize", "mail:send", "calendar:read", "calendar:write", "drive:read", "drive:write"];

async function fixture(t) {
	const database = new m.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await m.applyMigrations(database, migrationsDir);
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, created_at) VALUES
			('user-1', 'owner@example.com', 'hash', 'Owner', 1),
			('user-2', 'other@example.com', 'hash', 'Other', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('domain-1', 'user-1', 'example.com', 'zone-1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES
			('mailbox-1', 'user-1', 'domain-1', 'owner', 1),
			('mailbox-3', 'user-1', 'domain-1', 'sales', 1),
			('mailbox-2', 'user-2', 'domain-1', 'other', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, read, created_at) VALUES
			('message-1', 'user-1', 'mailbox-1', 'inbound', 'sam@sender.test', 'owner@example.com', 'Hello', 'Hi', 'received', 0, 1),
			('message-2', 'user-2', 'mailbox-2', 'inbound', 'sam@sender.test', 'other@example.com', 'Not yours', 'Hi', 'received', 0, 1);
	`);
	const env = {
		DB: database,
		BUCKET: { get: async () => null, put: async () => {}, delete: async () => {}, head: async () => null },
		KITE_RUNTIME: "node",
		APP_URL: ISSUER,
	};
	globalThis.__kiteNodeEnv = env;
	return { database, env };
}

async function connect(
	env,
	{ scopes = ALL, resource = APP, redirectUri = REDIRECT, now = new Date(), userId = "user-1", client } = {},
) {
	const registered =
		client ?? (await m.registerClient(env, { name: "Kite for Mac", redirectUris: [redirectUri] }, now));
	const code = await m.createAuthorizationCode(
		env,
		{
			clientId: registered.id,
			userId,
			redirectUri,
			redirectUriSent: true,
			codeChallenge: CHALLENGE,
			resource,
			scopes,
			mailboxIds: resource === APP ? [] : ["mailbox-1"],
		},
		now,
	);
	return { client: registered, code };
}

const exchange = (env, client, code, overrides = {}, now = new Date()) =>
	m.exchangeAuthorizationCode(
		env,
		{ clientId: client.id, code, redirectUri: REDIRECT, codeVerifier: VERIFIER, resource: APP, ...overrides },
		now,
	);

async function signedIn(env, options = {}) {
	const { client, code } = await connect(env, options);
	return { client, tokens: await exchange(env, client, code) };
}

const request = (url, token, init = {}) =>
	new Request(url, {
		...init,
		headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) },
	});

const jmap = (env, token, methodCalls) =>
	m.handleJmapRequest(
		request(`${ISSUER}/jmap/api`, token, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls }),
		}),
		env,
	);

async function rejects(promise, code) {
	await assert.rejects(promise, (error) => error instanceof m.OAuthError && error.code === code);
}

test("private-use redirect URIs: a reverse-DNS scheme, one slash, a path, nothing else", () => {
	for (const uri of [REDIRECT, "com.example.app:/oauth2redirect/provider", "net.midego.kite:/", "a.b:/x"])
		assert.equal(m.isPrivateUseRedirectUri(uri), true, uri);
	for (const uri of [
		"kite:/oauth",
		"javascript:/alert(1)",
		"data:/text",
		"file:/etc/passwd",
		"net.midego.kite://oauth",
		"net.midego.kite://evil.example/oauth",
		"net.midego.kite:oauth",
		"net.midego.kite:/oauth?x=1",
		"net.midego.kite:/oauth#f",
		"net.midego.kite:/o auth",
		"Net.Midego.Kite:/oauth",
		"net.midego.kite:/a\\b",
		".midego.kite:/oauth",
		"net..kite:/oauth",
		"https://kite.test/cb",
		`net.midego.kite:/${"a".repeat(1100)}`,
		"",
		null,
	])
		assert.equal(m.isPrivateUseRedirectUri(uri), false, String(uri));
	// Registration accepts it, next to https and loopback.
	assert.deepEqual(m.parseClientRegistration({ client_name: "Kite", redirect_uris: [REDIRECT, LOOPBACK] }), {
		name: "Kite",
		redirectUris: [REDIRECT, LOOPBACK],
	});
	assert.throws(
		() => m.parseClientRegistration({ redirect_uris: ["net.midego.kite://oauth"] }),
		(error) => error.code === "invalid_redirect_uri",
	);
	assert.equal(m.redirectUriHost(REDIRECT), "net.midego.kite");
	assert.equal(m.redirectUriHost(LOOPBACK), "127.0.0.1:43123");
});

test("each resource takes its own redirect URIs: MCP keeps https and loopback, apps take private-use and loopback", () => {
	assert.equal(m.redirectUriAllowedFor("mcp", "https://claude.ai/api/mcp/auth_callback"), true);
	assert.equal(m.redirectUriAllowedFor("mcp", LOOPBACK), true);
	assert.equal(m.redirectUriAllowedFor("mcp", REDIRECT), false);
	assert.equal(m.redirectUriAllowedFor("app", REDIRECT), true);
	assert.equal(m.redirectUriAllowedFor("app", LOOPBACK), true);
	assert.equal(m.redirectUriAllowedFor("app", "https://kite-app.example/cb"), false);
	assert.equal(m.redirectUriAllowedFor("app", "http://evil.example/cb"), false);
});

test("a private-use redirect URI matches only itself, character for character", () => {
	assert.equal(m.redirectUriMatches(REDIRECT, REDIRECT), true);
	for (const given of [
		"net.midego.kite:/oauth/",
		"net.midego.kite:/OAuth",
		"NET.MIDEGO.KITE:/oauth",
		"net.midego.kite:/oauth2",
		"net.midego.kitex:/oauth",
		"net.midego.kite://oauth",
		"net.midego.kite:/oauth?x=1",
	])
		assert.equal(m.redirectUriMatches(REDIRECT, given), false, given);
	// The answer keeps the scheme and puts the parameters in its query.
	const back = new URL(m.authorizationRedirect(REDIRECT, { code: "c", state: "s", iss: ISSUER }));
	assert.equal(back.protocol, "net.midego.kite:");
	assert.equal(back.pathname, "/oauth");
	assert.deepEqual(Object.fromEntries(back.searchParams), { code: "c", state: "s", iss: ISSUER });
});

test("the authorization request picks the app resource by its resource parameter, with the app scopes", () => {
	const client = { id: "mcpc_1", name: "Kite for Mac", redirectUris: [REDIRECT] };
	const base = {
		client_id: "mcpc_1",
		redirect_uri: REDIRECT,
		response_type: "code",
		code_challenge: CHALLENGE,
		code_challenge_method: "S256",
		state: "xyz",
		resource: APP,
	};
	assert.equal(m.requestedResourceKind(APP, ISSUER), "app");
	assert.equal(m.requestedResourceKind(`${APP}/`, ISSUER), "app");
	assert.equal(m.requestedResourceKind(null, ISSUER), "mcp");
	assert.equal(m.requestedResourceKind(MCP, ISSUER), "mcp");
	assert.equal(m.requestedResourceKind("https://other.test/app", ISSUER), "mcp");
	const check = (params, kind = "app", registration = client) =>
		m.checkAuthorizationRequest(
			new URLSearchParams(params),
			registration,
			kind === "app" ? APP : MCP,
			kind === "app" ? m.APP_OAUTH_SCOPES : m.OAUTH_SUPPORTED_SCOPES,
			kind,
		);
	const ok = check(base);
	assert.equal(ok.kind, "ok");
	assert.equal(ok.request.kind, "app");
	assert.equal(ok.request.resource, APP);
	assert.deepEqual(ok.request.scopes, ALL);
	assert.deepEqual(m.defaultCheckedScopes(ok.request.scopes, "app"), ALL);
	assert.deepEqual(check({ ...base, scope: "mail:send mcp:read mail:read" }).request.scopes, [
		"mail:read",
		"mail:send",
	]);
	assert.equal(check({ ...base, scope: "mcp:read" }).error, "invalid_scope");
	// Reading is part of every app sign-in: a request that leaves it out goes back to the app at once, instead of
	// showing a consent screen that could never be allowed. MCP has no such rule.
	for (const scope of ["mail:send", "mail:organize mail:send"]) {
		const refused = check({ ...base, scope });
		assert.equal(refused.kind, "redirect", scope);
		assert.equal(refused.error, "invalid_scope", scope);
		assert.equal(refused.redirectUri, REDIRECT);
		assert.equal(refused.state, "xyz");
	}
	// PKCE stays required, S256 only.
	assert.equal(check({ ...base, code_challenge: "" }).error, "invalid_request");
	assert.equal(check({ ...base, code_challenge_method: "plain" }).error, "invalid_request");
	// A web redirect never gets an app token, and an MCP request never goes to a private-use address: shown in Kite.
	const web = { ...client, redirectUris: ["https://kite-app.example/cb"] };
	assert.equal(check({ ...base, redirect_uri: "https://kite-app.example/cb" }, "app", web).kind, "fatal");
	const { resource: _resource, ...mcpBase } = base;
	assert.equal(check(mcpBase, "mcp").kind, "fatal");
	// A loopback app works too (RFC 8252 §7.3), on any port.
	const loopback = { ...client, redirectUris: [LOOPBACK] };
	assert.equal(check({ ...base, redirect_uri: "http://127.0.0.1:50000/callback" }, "app", loopback).kind, "ok");
	assert.equal(m.isAppScopeSet(["mail:read"]), true);
	assert.equal(m.isAppScopeSet(["mail:send"]), false);
	assert.equal(m.isAppScopeSet(["mail:read", "mcp:read"]), false);
	assert.equal(m.isAppScopeSet([]), false);
});

test("writing to Calendar or Drive needs reading it too, on the server and on the consent screen alike", () => {
	const client = { id: "mcpc_1", name: "Kite for Mac", redirectUris: [REDIRECT] };
	const base = {
		client_id: "mcpc_1",
		redirect_uri: REDIRECT,
		response_type: "code",
		code_challenge: CHALLENGE,
		code_challenge_method: "S256",
		state: "xyz",
		resource: APP,
	};
	const check = (scope) =>
		m.checkAuthorizationRequest(new URLSearchParams({ ...base, scope }), client, APP, m.APP_OAUTH_SCOPES, "app");
	for (const scope of ["mail:read calendar:write", "mail:read drive:write", "mail:read calendar:read drive:write"]) {
		const refused = check(scope);
		assert.equal(refused.kind, "redirect", scope);
		assert.equal(refused.error, "invalid_scope", scope);
		assert.equal(refused.state, "xyz", scope);
	}
	for (const scope of [
		"mail:read calendar:read",
		"mail:read calendar:read calendar:write",
		"mail:read drive:read drive:write",
	])
		assert.equal(check(scope).kind, "ok", scope);
	assert.equal(m.isAppScopeSet(["mail:read", "calendar:write"]), false);
	assert.equal(m.isAppScopeSet(["mail:read", "drive:write"]), false);
	assert.equal(m.isAppScopeSet(["mail:read", "drive:read", "drive:write"]), true);
	assert.equal(m.isAppScopeSet(ALL), true);
	assert.deepEqual(m.missingAppReadScope(["mail:read", "drive:write"]), ["drive:write", "drive:read"]);
	assert.equal(m.missingAppReadScope(ALL), null);
	// The consent screen keeps its own copy of the pairs, so its chunk never loads the OAuth server's code.
	assert.deepEqual(m.APP_SCOPE_READ_FOR_WRITE, m.APP_OAUTH_READ_FOR_WRITE);
	// Ticking a write scope ticks its read scope; clearing a read scope clears its write scope.
	assert.deepEqual(m.toggledAppScope(["mail:read"], "calendar:write", true).sort(), [
		"calendar:read",
		"calendar:write",
		"mail:read",
	]);
	assert.deepEqual(m.toggledAppScope(["mail:read", "drive:read", "drive:write"], "drive:read", false), ["mail:read"]);
	assert.deepEqual(m.toggledAppScope(["mail:read", "drive:read", "drive:write"], "drive:write", false).sort(), [
		"drive:read",
		"mail:read",
	]);
	assert.deepEqual(m.toggledAppScope(["mail:read"], "mail:send", true), ["mail:read", "mail:send"]);
	// Every app scope has words of its own on the consent screen and in Settings; drive:write names public links.
	for (const scope of m.APP_OAUTH_SCOPES) assert.notEqual(m.appScopeOption(scope).label, scope, scope);
	assert.match(m.appScopeOption("drive:write").description, /public links/);
	assert.match(m.appScopeOption("calendar:write").description, /send mail/);
});

test("readAuthorization chooses the resource from the request, and refuses a resource that is neither", async (t) => {
	const { env } = await fixture(t);
	const client = await m.registerClient(env, { name: "Kite for Mac", redirectUris: [REDIRECT] }, new Date());
	const params = (extra) =>
		new URLSearchParams({
			client_id: client.id,
			response_type: "code",
			code_challenge: CHALLENGE,
			code_challenge_method: "S256",
			...extra,
		});
	const app = (await m.readAuthorization(env, params({ resource: APP }), ISSUER)).check;
	assert.equal(app.kind, "ok");
	assert.equal(app.request.kind, "app");
	// Without a resource it is an MCP request, which this private-use redirect cannot serve.
	assert.equal((await m.readAuthorization(env, params({}), ISSUER)).check.kind, "fatal");
	const other = (await m.readAuthorization(env, params({ resource: `${ISSUER}/jmap` }), ISSUER)).check;
	assert.equal(other.kind, "fatal");
	const loopbackClient = await m.registerClient(env, { name: "Tool", redirectUris: [LOOPBACK] }, new Date());
	const wrongTarget = (
		await m.readAuthorization(
			env,
			new URLSearchParams({
				client_id: loopbackClient.id,
				response_type: "code",
				code_challenge: CHALLENGE,
				code_challenge_method: "S256",
				resource: `${ISSUER}/jmap`,
			}),
			ISSUER,
		)
	).check;
	assert.equal(wrongTarget.kind, "redirect");
	assert.equal(wrongTarget.error, "invalid_target");
	// The authorization server names every scope; the app resource's metadata only the app ones.
	const server = m.authorizationServerMetadata(ISSUER, m.OAUTH_SERVER_SCOPES);
	for (const scope of [...ALL, "mcp:read"]) assert.ok(server.scopes_supported.includes(scope), scope);
	const metadata = m.protectedResourceMetadata(ISSUER, m.APP_OAUTH_SCOPES, "app");
	assert.equal(metadata.resource, APP);
	assert.deepEqual(metadata.scopes_supported, ALL);
	assert.equal(m.protectedResourceMetadataUrl(ISSUER, "app"), `${ISSUER}/.well-known/oauth-protected-resource/app`);
});

test("PKCE: the code goes only to the verifier of its challenge, and a failed attempt uses it up", async (t) => {
	const { env } = await fixture(t);
	let flow = await connect(env);
	await rejects(exchange(env, flow.client, flow.code, { codeVerifier: `${VERIFIER.slice(0, -1)}A` }), "invalid_grant");
	await rejects(exchange(env, flow.client, flow.code), "invalid_grant");
	flow = await connect(env);
	await rejects(exchange(env, flow.client, flow.code, { codeVerifier: CHALLENGE }), "invalid_grant");
	flow = await connect(env);
	await rejects(exchange(env, flow.client, flow.code, { codeVerifier: undefined }), "invalid_grant");
	flow = await connect(env);
	const tokens = await exchange(env, flow.client, flow.code);
	assert.match(tokens.access_token, /^kite_at_/);
	assert.equal(tokens.scope, ALL.join(" "));
});

test("the token request repeats the redirect URI and resource exactly, before the code expires", async (t) => {
	const { env } = await fixture(t);
	let flow = await connect(env);
	await rejects(exchange(env, flow.client, flow.code, { redirectUri: "net.midego.kite:/oauth/" }), "invalid_grant");
	flow = await connect(env);
	await rejects(exchange(env, flow.client, flow.code, { redirectUri: null }), "invalid_grant");
	flow = await connect(env);
	await rejects(exchange(env, flow.client, flow.code, { resource: MCP }), "invalid_target");
	flow = await connect(env);
	const other = await m.registerClient(env, { name: "Other", redirectUris: [REDIRECT] }, new Date());
	await rejects(exchange(env, other, flow.code), "invalid_grant");
	flow = await connect(env, { now: new Date(Date.now() - 3 * 60_000) });
	await rejects(exchange(env, flow.client, flow.code), "invalid_grant");
	// An app code may only carry app scopes, reading among them.
	flow = await connect(env, { scopes: ["mail:send"] });
	await rejects(exchange(env, flow.client, flow.code), "invalid_grant");
	flow = await connect(env, { scopes: ["mail:read", "mcp:read"] });
	await rejects(exchange(env, flow.client, flow.code), "invalid_grant");
});

test("a code redeemed twice is refused and signs the app out of what the first use got", async (t) => {
	const { env } = await fixture(t);
	const { client, code } = await connect(env);
	const tokens = await exchange(env, client, code);
	assert.ok(await m.authenticateAppToken(env, request(`${ISSUER}/jmap/session`, tokens.access_token)));
	await rejects(exchange(env, client, code), "invalid_grant");
	assert.equal(await m.authenticateAppToken(env, request(`${ISSUER}/jmap/session`, tokens.access_token)), null);
	await rejects(
		m.refreshTokens(
			env,
			{ clientId: client.id, refreshToken: tokens.refresh_token, resource: null, scope: null },
			new Date(),
		),
		"invalid_grant",
	);
});

test("an app grant covers every mailbox its user can read, and only hashes are stored", async (t) => {
	const { env, database } = await fixture(t);
	const { tokens } = await signedIn(env);
	const [key] = database.db.prepare("SELECT * FROM api_keys WHERE kind = 'oauth'").all();
	assert.equal(key.mailbox_scope_enabled, 0);
	assert.deepEqual(JSON.parse(key.scopes), ALL);
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM mcp_key_mailboxes").get().n, 0);
	const dump = JSON.stringify(database.db.prepare("SELECT * FROM mcp_oauth_tokens").all());
	assert.equal(dump.includes(tokens.access_token), false);
	assert.equal(dump.includes(tokens.refresh_token), false);
	const principal = await m.authenticateAppToken(env, request(`${ISSUER}/jmap/session`, tokens.access_token));
	assert.equal(principal.userId, "user-1");
	assert.equal(principal.mailboxIds, null);
	assert.deepEqual(principal.app, { keyId: key.id, scopes: ALL });
	const [listed] = await m.listGrants(env, "user-1");
	assert.equal(listed.resource, APP);
	assert.equal(m.resourceKindOf(listed.resource), "app");
	assert.equal(m.resourceKindOf(MCP), "mcp");
});

test("tokens are bound to their resource: app tokens never reach /mcp or the key paths, MCP tokens never reach apps", async (t) => {
	const { env } = await fixture(t);
	const { tokens } = await signedIn(env);
	const at = (token) => request(`${ISSUER}/jmap/session`, token);
	assert.equal(await m.authenticateMcpRequest(env, request(MCP, tokens.access_token), MCP), null);
	assert.equal(await m.authenticateApiKeyValue(env, tokens.access_token), null);
	assert.equal(await m.authenticateAppToken(env, at(tokens.refresh_token)), null);
	// Another origin (another APP_URL) is another audience.
	assert.equal(await m.authenticateAppToken({ ...env, APP_URL: "https://other.test" }, at(tokens.access_token)), null);
	const mcpClient = await m.registerClient(env, { name: "MCP tool", redirectUris: [LOOPBACK] }, new Date());
	const mcpFlow = await connect(env, { client: mcpClient, resource: MCP, redirectUri: LOOPBACK, scopes: ["mcp:read"] });
	const mcp = await m.exchangeAuthorizationCode(
		env,
		{ clientId: mcpClient.id, code: mcpFlow.code, redirectUri: LOOPBACK, codeVerifier: VERIFIER, resource: MCP },
		new Date(),
	);
	assert.ok(await m.authenticateMcpRequest(env, request(MCP, mcp.access_token), MCP));
	assert.equal(await m.authenticateAppToken(env, at(mcp.access_token)), null);
	assert.equal((await m.handleJmapRequest(at(mcp.access_token), env)).status, 401);
});

test("an expired access token is refused, and so is a disabled user's", async (t) => {
	const { env, database } = await fixture(t);
	const { tokens } = await signedIn(env);
	const at = () => request(`${ISSUER}/jmap/session`, tokens.access_token);
	assert.ok(await m.authenticateAppToken(env, at()));
	database.db.prepare("UPDATE users SET disabled = 1 WHERE id = 'user-1'").run();
	assert.equal(await m.authenticateAppToken(env, at()), null);
	database.db.prepare("UPDATE users SET disabled = 0 WHERE id = 'user-1'").run();
	database.db.prepare("UPDATE mcp_oauth_tokens SET expires_at = 1 WHERE kind = 'access'").run();
	assert.equal(await m.authenticateAppToken(env, at()), null);
	const answer = await m.handleJmapRequest(at(), env);
	assert.equal(answer.status, 401);
	assert.match(answer.headers.get("WWW-Authenticate"), /error="invalid_token"/);
});

test("refresh rotates the pair, keeps the scopes and cannot widen them; a reused refresh token signs the app out", async (t) => {
	const { env } = await fixture(t);
	const { client, tokens } = await signedIn(env, { scopes: ["mail:read"] });
	const refresh = (refreshToken, extra = {}) =>
		m.refreshTokens(env, { clientId: client.id, refreshToken, resource: APP, scope: null, ...extra }, new Date());
	await rejects(refresh(tokens.refresh_token, { scope: "mail:read mail:send" }), "invalid_scope");
	await rejects(refresh(tokens.refresh_token, { resource: MCP }), "invalid_target");
	const renewed = await refresh(tokens.refresh_token);
	assert.notEqual(renewed.refresh_token, tokens.refresh_token);
	assert.equal(renewed.scope, "mail:read");
	assert.equal(await m.authenticateAppToken(env, request(`${ISSUER}/jmap/session`, tokens.access_token)), null);
	assert.ok(await m.authenticateAppToken(env, request(`${ISSUER}/jmap/session`, renewed.access_token)));
	// Past the one-minute grace window, the old refresh token is theft: the whole grant goes.
	await rejects(
		m.refreshTokens(
			env,
			{ clientId: client.id, refreshToken: tokens.refresh_token, resource: APP, scope: null },
			new Date(Date.now() + 2 * 60_000),
		),
		"invalid_grant",
	);
	assert.equal(await m.authenticateAppToken(env, request(`${ISSUER}/jmap/session`, renewed.access_token)), null);
});

test("revocation: the app's refresh token signs it out, an access token ends only itself, Settings and a new password end it all", async (t) => {
	const { env } = await fixture(t);
	const live = async (token) => !!(await m.authenticateAppToken(env, request(`${ISSUER}/jmap/session`, token)));
	let session = await signedIn(env);
	// Another client cannot revoke it.
	const stranger = await m.registerClient(env, { name: "Stranger", redirectUris: [REDIRECT] }, new Date());
	await m.revokeToken(env, session.tokens.refresh_token, stranger.id);
	assert.equal(await live(session.tokens.access_token), true);
	await m.revokeToken(env, session.tokens.access_token, session.client.id);
	assert.equal(await live(session.tokens.access_token), false);
	const renewed = await m.refreshTokens(
		env,
		{ clientId: session.client.id, refreshToken: session.tokens.refresh_token, resource: null, scope: null },
		new Date(),
	);
	assert.equal(await live(renewed.access_token), true);
	await m.revokeToken(env, renewed.refresh_token, session.client.id);
	assert.equal(await live(renewed.access_token), false);
	assert.deepEqual(await m.listGrants(env, "user-1"), []);
	// Settings → Apps and devices → Revoke.
	session = await signedIn(env);
	const [grant] = await m.listGrants(env, "user-1");
	await m.deleteGrant(env, grant.id);
	assert.equal(await live(session.tokens.access_token), false);
	// A new password signs every app out.
	session = await signedIn(env);
	const revoked = await m.setPasswordAndEndAccess(env, "user-1", "new-hash");
	assert.equal(revoked.apps, 1);
	assert.equal(await live(session.tokens.access_token), false);
	await rejects(
		m.refreshTokens(
			env,
			{ clientId: session.client.id, refreshToken: session.tokens.refresh_token, resource: null, scope: null },
			new Date(),
		),
		"invalid_grant",
	);
});

test("audit: an app sign-in and each way it ends write one row, with the app's device and why; MCP grants write none", async (t) => {
	const { env, database } = await fixture(t);
	const rows = () =>
		database.db
			.prepare("SELECT action, actor_user_id, target_user_id, metadata FROM audit_logs ORDER BY rowid")
			.all()
			.map((row) => ({ ...row, metadata: JSON.parse(row.metadata) }));
	const tokenRequest = new Request(`${ISSUER}/api/oauth/token`, {
		method: "POST",
		headers: { "user-agent": "Kite/1.0 (Macintosh; Mac OS X 15_0)", "cf-ipcountry": "NL" },
	});
	const { client, code } = await connect(env, { scopes: ["mail:read", "mail:send"] });
	const tokens = await m.exchangeAuthorizationCode(
		env,
		{ clientId: client.id, code, redirectUri: REDIRECT, codeVerifier: VERIFIER, resource: APP },
		new Date(),
		tokenRequest,
	);
	const [signedInRow] = rows();
	assert.equal(signedInRow.action, "auth.app_signed_in");
	assert.equal(signedInRow.actor_user_id, "user-1");
	assert.equal(signedInRow.target_user_id, "user-1");
	assert.equal(signedInRow.metadata.appName, "Kite for Mac");
	assert.deepEqual(signedInRow.metadata.scopes, ["mail:read", "mail:send"]);
	assert.equal(signedInRow.metadata.country, "NL");
	assert.ok(signedInRow.metadata.keyId);
	assert.equal(JSON.stringify(signedInRow.metadata).includes(tokens.access_token), false, "never a token");

	// The app signs itself out (RFC 7009); revoking it again, or a second revocation at once, writes nothing more.
	await m.revokeToken(env, tokens.refresh_token, client.id, tokenRequest);
	assert.equal(await m.revokeGrant(env, signedInRow.metadata.keyId, "settings"), false);
	const signedOut = rows().slice(1);
	assert.equal(signedOut.length, 1);
	assert.equal(signedOut[0].action, "auth.app_signed_out");
	assert.equal(signedOut[0].metadata.reason, "app");
	assert.equal(signedOut[0].metadata.keyId, signedInRow.metadata.keyId);
	assert.equal(signedOut[0].metadata.appName, "Kite for Mac");

	// Settings → Apps and devices, a sign-in code used twice, and the same app signing in again.
	const settings = await signedIn(env);
	const [grant] = await m.listGrants(env, "user-1");
	assert.equal(await m.revokeGrant(env, grant.id, "settings"), true);
	const reused = await connect(env, { client: settings.client });
	await exchange(env, settings.client, reused.code);
	await rejects(exchange(env, settings.client, reused.code), "invalid_grant");
	await signedIn(env, { client: settings.client });
	await signedIn(env, { client: settings.client });
	const reasons = rows()
		.filter((row) => row.action === "auth.app_signed_out")
		.map((row) => row.metadata.reason);
	assert.deepEqual(reasons, ["app", "settings", "code_reused", "replaced"]);

	// An MCP grant is not an app sign-in.
	const before = rows().length;
	const mcpClient = await m.registerClient(env, { name: "Agent", redirectUris: [LOOPBACK] }, new Date());
	const mcp = await connect(env, { client: mcpClient, resource: MCP, redirectUri: LOOPBACK, scopes: ["mcp:read"] });
	const mcpTokens = await m.exchangeAuthorizationCode(
		env,
		{ clientId: mcpClient.id, code: mcp.code, redirectUri: LOOPBACK, codeVerifier: VERIFIER, resource: MCP },
		new Date(),
	);
	await m.revokeToken(env, mcpTokens.refresh_token, mcpClient.id);
	assert.equal(rows().length, before);

	// Not used for 30 days: the daily clean-up signs it out once its refresh token expired.
	database.db.exec("UPDATE mcp_oauth_tokens SET expires_at = 1");
	assert.equal(await m.pruneMcpOAuth(env, new Date()), 1);
	// Past the limit of signed-in apps, the oldest is signed out (each sign-in here is another app).
	for (let i = 0; i <= m.OAUTH_MAX_GRANTS_PER_USER; i++) await signedIn(env);
	const lastReasons = rows()
		.filter((row) => row.action === "auth.app_signed_out")
		.map((row) => row.metadata.reason)
		.slice(-2);
	assert.deepEqual(lastReasons, ["expired", "limit"]);
});

test("signing in again replaces the app's earlier grant, but not the same client's MCP grant", async (t) => {
	const { env } = await fixture(t);
	const client = await m.registerClient(env, { name: "Both", redirectUris: [REDIRECT, LOOPBACK] }, new Date());
	const mcpFlow = await connect(env, { client, resource: MCP, redirectUri: LOOPBACK, scopes: ["mcp:read"] });
	await m.exchangeAuthorizationCode(
		env,
		{ clientId: client.id, code: mcpFlow.code, redirectUri: LOOPBACK, codeVerifier: VERIFIER, resource: MCP },
		new Date(),
	);
	const first = await signedIn(env, { client });
	const second = await signedIn(env, { client });
	const grants = await m.listGrants(env, "user-1");
	assert.deepEqual(grants.map((grant) => m.resourceKindOf(grant.resource)).sort(), ["app", "mcp"]);
	assert.equal(await m.authenticateAppToken(env, request(`${ISSUER}/jmap/session`, first.tokens.access_token)), null);
	assert.ok(await m.authenticateAppToken(env, request(`${ISSUER}/jmap/session`, second.tokens.access_token)));
});

test("JMAP: a 401 points to the app resource, and an app token opens the session with what it may do", async (t) => {
	const { env } = await fixture(t);
	const none = await m.handleJmapRequest(new Request(`${ISSUER}/jmap/session`), env);
	assert.equal(none.status, 401);
	assert.match(
		none.headers.get("WWW-Authenticate"),
		/^Basic realm="Kite JMAP", Bearer resource_metadata="https:\/\/kite\.test\/\.well-known\/oauth-protected-resource\/app"$/,
	);
	const bogus = await m.handleJmapRequest(request(`${ISSUER}/jmap/session`, "kite_at_nonsense"), env);
	assert.equal(bogus.status, 401);
	const reader = await signedIn(env, { scopes: ["mail:read"] });
	const session = await (
		await m.handleJmapRequest(request(`${ISSUER}/jmap/session`, reader.tokens.access_token), env)
	).json();
	assert.equal(session.username, "owner@example.com");
	assert.equal(session.accounts["user-1"].isReadOnly, true);
	// Reading mail alone gives an app no modules, and changing the calendar is no reason to call the mail writable.
	assert.deepEqual(session.capabilities[m.KITE_APP_CAPABILITY].modules, []);
	const planner = await signedIn(env, {
		client: reader.client,
		scopes: ["mail:read", "calendar:read", "calendar:write"],
	});
	const planning = await (
		await m.handleJmapRequest(request(`${ISSUER}/jmap/session`, planner.tokens.access_token), env)
	).json();
	assert.equal(planning.accounts["user-1"].isReadOnly, true);
	assert.deepEqual(planning.capabilities[m.KITE_APP_CAPABILITY].modules, ["calendar"]);
	const writer = await signedIn(env, { client: reader.client });
	const full = await (
		await m.handleJmapRequest(request(`${ISSUER}/jmap/session`, writer.tokens.access_token), env)
	).json();
	assert.equal(full.accounts["user-1"].isReadOnly, false);
	// An app that may send also learns what its composer follows.
	const compose = m.appComposeFacts(0, 25);
	assert.deepEqual(full.capabilities[m.KITE_APP_CAPABILITY].modules, ["calendar", "drive"]);
	assert.deepEqual(full.capabilities[m.KITE_APP_CAPABILITY].compose, compose);
	assert.deepEqual(full.accounts["user-1"].accountCapabilities[m.KITE_APP_CAPABILITY], {
		modules: ["calendar", "drive"],
		// B5: what a request naming it gets, so an app can tell this server from one before.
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
		compose,
	});
	// A request may name the capability in `using`.
	const using = await m.handleJmapRequest(
		request(`${ISSUER}/jmap/api`, writer.tokens.access_token, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", m.KITE_APP_CAPABILITY],
				methodCalls: [["Mailbox/get", { accountId: "user-1" }, "0"]],
			}),
		}),
		env,
	);
	assert.equal(using.status, 200);
	assert.equal((await using.json()).methodResponses[0][0], "Mailbox/get");
});

test("urn:kite:app names the modules that are on for the user and that the grant may read", async (t) => {
	assert.deepEqual(Object.keys(m.appModulesSurface(["calendar", "drive", "finance"], ALL).capabilities), [
		m.KITE_APP_CAPABILITY,
	]);
	assert.deepEqual(
		m.appModulesSurface(["calendar", "drive", "finance"], ALL).capabilities[m.KITE_APP_CAPABILITY].modules,
		["calendar", "drive"],
	);
	assert.deepEqual(m.appModulesSurface(["drive"], ALL).capabilities[m.KITE_APP_CAPABILITY].modules, ["drive"]);
	assert.deepEqual(
		m.appModulesSurface(["calendar", "drive"], ["mail:read", "drive:read"]).capabilities[m.KITE_APP_CAPABILITY].modules,
		["drive"],
	);
	assert.deepEqual(m.appModulesSurface(["calendar", "drive"], ["mail:read"]).methods, {});
	assert.equal(m.appScopesReachModules(["mail:read", "mail:send"]), false);
	assert.equal(m.appScopesReachModules(["mail:read", "calendar:read"]), true);
	// Off for the install: gone from the next session.
	const { database, env } = await fixture(t);
	m.clearModuleStateCache();
	t.after(() => m.clearModuleStateCache());
	const { tokens } = await signedIn(env);
	database.db.exec("UPDATE module_settings SET enabled = 0 WHERE module_id = 'calendar'");
	const session = await (await m.handleJmapRequest(request(`${ISSUER}/jmap/session`, tokens.access_token), env)).json();
	assert.deepEqual(session.capabilities[m.KITE_APP_CAPABILITY].modules, ["drive"]);
});

test("JMAP: a read-only app reads its user's mail, but cannot move, write, send or upload", async (t) => {
	const { env, database } = await fixture(t);
	const { tokens } = await signedIn(env, { scopes: ["mail:read"] });
	const read = await (
		await jmap(env, tokens.access_token, [
			["Email/get", { ids: ["message-1", "message-2"], properties: ["id", "subject"] }, "0"],
			["Mailbox/get", { ids: null, properties: ["id", "name"] }, "1"],
		])
	).json();
	const [[, emails], [, mailboxes]] = read.methodResponses;
	assert.deepEqual(
		emails.list.map((email) => email.id),
		["message-1"],
	);
	assert.deepEqual(emails.notFound, ["message-2"]);
	assert.ok(
		mailboxes.list.some((mailbox) => mailbox.id === "mailbox-3"),
		"every mailbox the user can read",
	);
	assert.ok(!mailboxes.list.some((mailbox) => mailbox.id === "mailbox-2"));

	const write = await (
		await jmap(env, tokens.access_token, [
			["Email/set", { update: { "message-1": { "keywords/$seen": true } }, destroy: ["message-1"] }, "0"],
			["Email/set", { create: { d1: { mailboxIds: { "mailbox-1~drafts": true }, subject: "Hi" } } }, "1"],
			["Mailbox/set", { create: { f: { name: "Folder", parentId: "mailbox-1" } } }, "2"],
			["EmailSubmission/set", { create: { s: { emailId: "message-1", identityId: "x" } } }, "3"],
			["Email/import", { emails: {} }, "4"],
		])
	).json();
	const [[, organize], [, create], mailboxSet, submission, imported] = write.methodResponses;
	assert.equal(organize.notUpdated["message-1"].type, "forbidden");
	assert.equal(organize.notDestroyed["message-1"].type, "forbidden");
	assert.equal(create.notCreated.d1.type, "forbidden");
	for (const [name, answer] of [mailboxSet, submission, imported]) {
		assert.equal(name, "error");
		assert.equal(answer.type, "forbidden");
	}
	const row = database.db.prepare("SELECT read, status FROM messages WHERE id = 'message-1'").get();
	assert.deepEqual({ ...row }, { read: 0, status: "received" });
	const upload = await m.handleJmapRequest(
		request(`${ISSUER}/jmap/upload/user-1`, tokens.access_token, { method: "POST", body: "x" }),
		env,
	);
	assert.equal(upload.status, 403);
});

test("JMAP: mail:organize moves and flags mail, and an app that writes drafts may discard only drafts", async (t) => {
	const { env, database } = await fixture(t);
	const organizer = await signedIn(env, { scopes: ["mail:read", "mail:organize"] });
	const answer = await (
		await jmap(env, organizer.tokens.access_token, [
			["Email/set", { update: { "message-1": { "keywords/$seen": true } } }, "0"],
		])
	).json();
	assert.deepEqual(answer.methodResponses[0][1].updated, { "message-1": null });
	assert.equal(database.db.prepare("SELECT read FROM messages WHERE id = 'message-1'").get().read, 1);

	const writer = await signedIn(env, { scopes: ["mail:read", "mail:send"], client: organizer.client });
	database.db.exec(
		"INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, created_at) VALUES ('draft-1', 'user-1', 'mailbox-1', 'outbound', 'owner@example.com', 'sam@sender.test', 'Draft', 'draft', 1)",
	);
	const discard = await (
		await jmap(env, writer.tokens.access_token, [["Email/set", { destroy: ["draft-1", "message-1"] }, "0"]])
	).json();
	const result = discard.methodResponses[0][1];
	assert.deepEqual(result.destroyed, ["draft-1"]);
	assert.equal(result.notDestroyed["message-1"].type, "forbidden");
	assert.equal(database.db.prepare("SELECT status FROM messages WHERE id = 'message-1'").get().status, "received");
});

test("JMAP: a submitted draft is reported destroyed only once its row is gone", async (t) => {
	const { env, database } = await fixture(t);
	const { tokens } = await signedIn(env, { scopes: ["mail:read", "mail:send"] });
	database.db.exec("UPDATE domains SET sending_provider = 'cloudflare', sending_enabled = 1 WHERE id = 'domain-1'");
	env.EMAIL = { send: async () => ({ messageId: "<sent@example.com>" }) };
	env.OUTBOUND_QUEUE = { send: async () => {} };
	const draft = (id) =>
		database.db.exec(
			`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, created_at) VALUES ('${id}', 'user-1', 'mailbox-1', 'outbound', 'owner@example.com', 'sam@sender.test', 'Draft', 'draft', 1)`,
		);
	const submit = async (id) =>
		(
			await (
				await jmap(env, tokens.access_token, [
					["EmailSubmission/set", { create: { s: { emailId: id, identityId: "mailbox-1~owner@example.com" } } }, "0"],
				])
			).json()
		).methodResponses;
	const quiet = t.mock.method(console, "error", () => {});
	// Files the storage does not delete now are deleted later, so that is a warning.
	const waiting = t.mock.method(console, "warn", () => {});

	// The row could not be deleted: the send stands, and nothing tells the client the draft is gone.
	draft("draft-kept");
	const prepare = database.prepare.bind(database);
	database.prepare = (sql) => {
		if (/^delete from "messages"/i.test(sql)) throw new Error("disk I/O error");
		return prepare(sql);
	};
	const kept = await submit("draft-kept");
	database.prepare = prepare;
	assert.ok(kept[0][1].created?.s, JSON.stringify(kept));
	assert.deepEqual(
		kept.map(([name]) => name),
		["EmailSubmission/set"],
	);
	assert.ok(database.db.prepare("SELECT id FROM messages WHERE id = 'draft-kept'").get());

	// The row went and only its objects failed: the draft is gone, and the client is told.
	draft("draft-gone");
	const remove = env.BUCKET.delete;
	env.BUCKET.delete = async () => {
		throw new Error("bucket unavailable");
	};
	const gone = await submit("draft-gone");
	env.BUCKET.delete = remove;
	assert.ok(gone[0][1].created?.s, JSON.stringify(gone));
	assert.deepEqual(gone[1]?.[1]?.destroyed, ["draft-gone"]);
	assert.equal(database.db.prepare("SELECT id FROM messages WHERE id = 'draft-gone'").get(), undefined);
	assert.ok(quiet.mock.callCount() >= 1 && waiting.mock.callCount() >= 1, "both failed cleanups are logged");
});

test("the JMAP scope rules: keys are never refused, apps only within their scopes and never into module methods", () => {
	const key = {};
	const reader = { app: { scopes: ["mail:read"] } };
	const sender = { app: { scopes: ["mail:read", "mail:send"] } };
	for (const name of ["Mailbox/set", "EmailSubmission/set", "Email/import", "Calendar/get"])
		assert.equal(m.jmapMethodRefusal(key, name), null, name);
	for (const name of ["Email/get", "Email/query", "Mailbox/get", "Thread/get", "Identity/get", "Email/set"])
		assert.equal(m.jmapMethodRefusal(reader, name), null, name);
	for (const name of ["Mailbox/set", "EmailSubmission/set", "Email/import", "Identity/set", "Calendar/get"])
		assert.equal(m.jmapMethodRefusal(reader, name)?.type, "forbidden", name);
	assert.equal(m.jmapMethodRefusal(sender, "EmailSubmission/set"), null);
	assert.equal(m.jmapMethodRefusal(sender, "Mailbox/set")?.type, "forbidden");
	// Decision 8: only an app token with mail:send may send from a connected account.
	assert.equal(m.jmapSendsAsConnected(key), false);
	assert.equal(m.jmapSendsAsConnected(reader), false);
	assert.equal(m.jmapSendsAsConnected(sender), true);
});

test("JMAP send-as (decision 8): an app with mail:send sends from its user's connected accounts, with the web session's checks", async (t) => {
	const { env, database } = await fixture(t);
	Object.assign(env, {
		APP_ENCRYPTION_KEY: "test-only-invented-encryption-key-0123456789abcdef",
		OUTBOUND_QUEUE: { send: async () => undefined },
		AGENT_QUEUE: { send: async () => undefined },
		EMAIL: { send: async () => assert.fail("a send as a connected account never uses Kite's own sending") },
	});
	const columns =
		"id, user_id, mailbox_id, label, address, preset, imap_host, imap_port, imap_security, smtp_host, smtp_port, smtp_security, username, secret, smtp_verified_at, created_at, updated_at";
	database.db.exec(`
		INSERT INTO external_accounts (${columns}) VALUES
			('xacct-gmail', 'user-1', 'mailbox-1', 'Gmail', 'me@gmail.com', 'gmail', 'imap.gmail.com', 993, 'tls', 'smtp.gmail.com', 465, 'tls', 'me@gmail.com', 'enc:v1:x:y', 1, 1, 1),
			('xacct-own', 'user-1', 'mailbox-1', 'Own server', 'me@own.test', 'other', 'imap.own.test', 993, 'tls', 'smtp.own.test', 465, 'tls', 'me@own.test', 'enc:v1:x:y', 1, 1, 1),
			('xacct-theirs', 'user-2', 'mailbox-2', 'Theirs', 'them@gmail.com', 'gmail', 'imap.gmail.com', 993, 'tls', 'smtp.gmail.com', 465, 'tls', 'them@gmail.com', 'enc:v1:x:y', 1, 1, 1);
	`);
	const API_KEY = "ep_appsendaskey";
	database.db
		.prepare(
			"INSERT INTO api_keys (id, user_id, name, prefix, key_hash, scopes, created_at) VALUES ('key-1', 'user-1', 'Key', ?, ?, '[\"jmap\"]', 1)",
		)
		.run(API_KEY.slice(0, 12), bcrypt.hashSync(API_KEY, 4));
	const gmail = "mailbox-1~me@gmail.com";
	const draftFrom = (token, from) =>
		jmap(env, token, [
			[
				"Email/set",
				{
					create: {
						d: {
							mailboxIds: { "mailbox-1~drafts": true },
							from: [{ email: from }],
							to: [{ email: "sam@sender.test" }],
							subject: "From my Gmail",
							textBody: [{ partId: "1", type: "text/plain" }],
							bodyValues: { 1: { value: "Hi" } },
						},
					},
				},
				"0",
			],
		]).then((response) => response.json());
	const identityIds = async (token) =>
		(await (await jmap(env, token, [["Identity/get", { ids: null }, "0"]])).json()).methodResponses[0][1].list.map(
			(identity) => identity.id,
		);

	// The app with mail:send gets the connected account that may send now, and nothing the web composer would refuse:
	// an unproven "Other" address, another user's account.
	const { tokens } = await signedIn(env, { scopes: ["mail:read", "mail:send"] });
	const ids = await identityIds(tokens.access_token);
	assert.ok(ids.includes(gmail), "the connected account is an identity");
	assert.ok(ids.includes("mailbox-1~owner@example.com"), "the mailbox's own address still is");
	assert.ok(!ids.some((id) => id.endsWith("~me@own.test") || id.endsWith("~them@gmail.com")));

	const created = (await draftFrom(tokens.access_token, "me@gmail.com")).methodResponses[0][1];
	const draftId = created.created?.d?.id;
	assert.ok(draftId, JSON.stringify(created.notCreated));
	assert.match(
		database.db.prepare("SELECT from_addr FROM messages WHERE id = ?").get(draftId).from_addr,
		/<me@gmail\.com>$/,
	);
	for (const refused of ["me@own.test", "them@gmail.com"])
		assert.ok((await draftFrom(tokens.access_token, refused)).methodResponses[0][1].notCreated?.d, refused);

	// Submitting hands the send to the account's own SMTP path (which then fails here on the made-up secret), never to
	// Kite's sending: the send job names the account.
	await jmap(env, tokens.access_token, [
		["EmailSubmission/set", { create: { s: { emailId: draftId, identityId: gmail } } }, "0"],
	]);
	const job = JSON.parse(database.db.prepare("SELECT payload FROM outbound_jobs").get().payload);
	assert.equal(job.externalAccountId, "xacct-gmail");
	assert.equal(job.connectedAccounts, true);

	// The same checks as the composer: sending turned off on the account refuses it at once.
	database.db.exec("UPDATE external_accounts SET send_enabled = 0 WHERE id = 'xacct-gmail'");
	assert.ok(!(await identityIds(tokens.access_token)).includes(gmail));
	assert.ok((await draftFrom(tokens.access_token, "me@gmail.com")).methodResponses[0][1].notCreated?.d);
	database.db.exec("UPDATE external_accounts SET send_enabled = 1 WHERE id = 'xacct-gmail'");

	// A JMAP key or app password never sends as a connected account.
	assert.ok(!(await identityIds(API_KEY)).includes(gmail));
	assert.ok((await draftFrom(API_KEY, "me@gmail.com")).methodResponses[0][1].notCreated?.d);
});

test("the app's compose facts: the user's undo delay within the web's choices and the admin's outgoing limit", () => {
	assert.deepEqual(m.appComposeFacts(10, 25), {
		undoSendSeconds: 10,
		maxAttachments: 10,
		maxAttachmentBytes: 25_000_000,
		draftMessageId: true,
		confirmSuppressed: true,
	});
	assert.equal(m.appComposeFacts(-5, 5).undoSendSeconds, 0);
	assert.equal(m.appComposeFacts(90, 5).undoSendSeconds, 30);
	assert.equal(m.appComposeFacts(Number.NaN, 5).undoSendSeconds, 0);
	assert.equal(m.appComposeFacts(0, 0).maxAttachmentBytes, 25_000_000, "an unusable limit falls back to the default");
	assert.equal(m.appComposeFacts(0, 2.5).maxAttachmentBytes, 2_500_000);
	const compose = m.appComposeFacts(5, 10);
	const capabilities = { [m.KITE_APP_CAPABILITY]: { modules: ["drive"] }, other: true };
	assert.deepEqual(m.withAppCompose(capabilities, compose), {
		[m.KITE_APP_CAPABILITY]: { modules: ["drive"], compose },
		other: true,
	});
	assert.deepEqual(
		m.withAppCompose({ other: true }, compose),
		{ other: true },
		"only an app session has the capability",
	);
});

test("a draft's headers: one Message-ID kept with its angle brackets, the first In-Reply-To id, every References id", () => {
	const app = { strict: true };
	const none = { messageId: null, inReplyTo: null, references: [] };
	assert.deepEqual(m.draftHeaders({}, app), none);
	assert.deepEqual(m.draftHeaders({ messageId: null, inReplyTo: "a@b", references: "c@d" }, app), none);
	assert.deepEqual(m.draftHeaders({ messageId: [] }, app), none);
	assert.deepEqual(m.draftHeaders({ messageId: ["abc.1@kite.local"] }, app).messageId, "<abc.1@kite.local>");
	assert.deepEqual(m.draftHeaders({ messageId: [" <abc.1@kite.local> "] }, app).messageId, "<abc.1@kite.local>");
	assert.deepEqual(
		m.draftHeaders({ messageId: ["a!#$%&'*+/=?^_`{|}~-.1@x[1]"] }, app).messageId,
		"<a!#$%&'*+/=?^_`{|}~-.1@x[1]>",
	);
	assert.deepEqual(m.draftHeaders({ inReplyTo: ["", "a@b", "c@d"], references: ["r1@x", 2, "", "r2@x"] }, app), {
		messageId: null,
		inReplyTo: "a@b",
		references: ["r1@x", "r2@x"],
	});
	const bad = [
		"abc",
		["a@b", "c@d"],
		[1],
		["no-at"],
		["a b@c"],
		["<a@b"],
		[`${"x".repeat(250)}@b`],
		["a\u0001b@c"],
		["a@b\u007f"],
		["caf\u00e9@kite.local"],
		["a@b\u200b"],
		["a@b@c"],
	];
	for (const value of bad)
		assert.deepEqual(
			m.draftHeaders({ messageId: value }, app),
			{ error: { type: "invalidProperties", properties: ["messageId"] } },
			JSON.stringify(value),
		);
	// Any other client keeps what it had before Kite read the property: an id that fails is ignored.
	for (const value of bad)
		assert.deepEqual(m.draftHeaders({ messageId: value, inReplyTo: ["a@b"] }, { strict: false }), {
			messageId: null,
			inReplyTo: "a@b",
			references: [],
		});
});

test("a submission confirms only a list of addresses, at most fifty", () => {
	assert.deepEqual(m.submissionConfirmedSuppressed(undefined), []);
	assert.deepEqual(m.submissionConfirmedSuppressed("sam@sender.test"), []);
	assert.deepEqual(m.submissionConfirmedSuppressed(["sam@sender.test", 3, "", "x".repeat(321)]), ["sam@sender.test"]);
	assert.equal(m.submissionConfirmedSuppressed(Array.from({ length: 60 }, (_, i) => `a${i}@b.test`)).length, 50);
});

test("JMAP compose for the app: its session says what the composer follows, a draft is found again by its Message-ID and a reply's draft joins the thread", async (t) => {
	const { env, database } = await fixture(t);
	database.db.exec(`
		UPDATE users SET undo_send_seconds = 10 WHERE id = 'user-1';
		UPDATE messages SET provider_message_id = '<parent.1@sender.test>', thread_id = 'thread-1' WHERE id = 'message-1';
	`);
	const session = async (token) =>
		(await (await m.handleJmapRequest(request(`${ISSUER}/jmap/session`, token), env)).json()).capabilities[
			m.KITE_APP_CAPABILITY
		];
	const reader = await signedIn(env, { scopes: ["mail:read"] });
	assert.equal((await session(reader.tokens.access_token)).compose, undefined, "only an app that may send");
	const { tokens } = await signedIn(env, { client: reader.client, scopes: ["mail:read", "mail:send"] });
	assert.deepEqual((await session(tokens.access_token)).compose, m.appComposeFacts(10, 25));

	const draft = (subject, extra = {}) => ({
		mailboxIds: { "mailbox-1~drafts": true },
		from: [{ email: "owner@example.com" }],
		to: [{ email: "sam@sender.test" }],
		subject,
		messageId: ["draft.1@kite.app"],
		textBody: [{ partId: "1", type: "text/plain" }],
		bodyValues: { 1: { value: subject } },
		...extra,
	});
	// Each save is create first, as the guide says: the query and the new version in one request, then, only once the
	// new version was created, the ids the query found destroyed. A save whose destroy answer was lost leaves its
	// version and the one before for the next save, which finds both.
	const save = async (subject, extra, { loseDestroy = false } = {}) => {
		const created = await jmap(env, tokens.access_token, [
			["Email/query", { filter: { inMailbox: "mailbox-1~drafts", header: ["Message-ID", "draft.1@kite.app"] } }, "q"],
			["Email/set", { create: { d: draft(subject, extra) } }, "s"],
		]).then((response) => response.json());
		const [found, set] = created.methodResponses.map((response) => response[1]);
		if (!set.created?.d || loseDestroy) return { set, destroyed: [] };
		const destroy = await jmap(env, tokens.access_token, [["Email/set", { destroy: found.ids }, "x"]]).then(
			(response) => response.json(),
		);
		return { set, destroyed: destroy.methodResponses[0][1].destroyed };
	};
	const reply = { inReplyTo: ["parent.1@sender.test"], references: ["parent.1@sender.test"] };
	const first = await save("First", reply);
	const firstId = first.set.created?.d?.id;
	assert.ok(firstId, JSON.stringify(first.set.notCreated));
	assert.deepEqual(first.destroyed, []);
	const row = database.db
		.prepare("SELECT provider_message_id, thread_id, in_reply_to FROM messages WHERE id = ?")
		.get(firstId);
	assert.deepEqual(
		{ ...row },
		{
			provider_message_id: "<draft.1@kite.app>",
			thread_id: "thread-1",
			in_reply_to: "parent.1@sender.test",
		},
	);
	await save("Lost answer", reply, { loseDestroy: true });
	const third = await save("Third", reply);
	assert.equal(third.destroyed.length, 2, "the first version and the one whose destroy the app never saw answered");
	const subjects = () =>
		database.db
			.prepare("SELECT subject FROM messages WHERE status = 'draft' ORDER BY subject")
			.all()
			.map((row) => row.subject);
	assert.deepEqual(subjects(), ["Third"], "one draft, the newest");
	// A version Kite refuses destroys nothing: the one before stays in Drafts.
	const refusedSave = await save("Refused", { ...reply, from: [{ email: "someone@else.test" }] });
	assert.ok(refusedSave.set.notCreated?.d, JSON.stringify(refusedSave.set));
	assert.deepEqual(subjects(), ["Third"], "the version before is kept");
	database.db.exec("DELETE FROM messages WHERE status = 'draft'");
	// A new message stays unthreaded, as before.
	const fresh = (await save("New")).set.created.d.id;
	assert.equal(database.db.prepare("SELECT thread_id FROM messages WHERE id = ?").get(fresh).thread_id, null);
	const refused = await (
		await jmap(env, tokens.access_token, [["Email/set", { create: { d: draft("Bad", { messageId: ["nope"] }) } }, "0"]])
	).json();
	assert.deepEqual(refused.methodResponses[0][1].notCreated.d, {
		type: "invalidProperties",
		properties: ["messageId"],
	});
	// A JMAP client that is not the app (an API key here) gets its draft saved as before, without the id.
	const API_KEY = "ep_composeaskey";
	database.db
		.prepare(
			"INSERT INTO api_keys (id, user_id, name, prefix, key_hash, scopes, created_at) VALUES ('key-1', 'user-1', 'Key', ?, ?, '[\"jmap\"]', 1)",
		)
		.run(API_KEY.slice(0, 12), bcrypt.hashSync(API_KEY, 4));
	const kept = await (
		await jmap(env, API_KEY, [["Email/set", { create: { d: draft("Other client", { messageId: ["nope"] }) } }, "0"]])
	).json();
	const keptId = kept.methodResponses[0][1].created?.d?.id;
	assert.ok(keptId, JSON.stringify(kept.methodResponses[0][1]));
	assert.equal(
		database.db.prepare("SELECT provider_message_id FROM messages WHERE id = ?").get(keptId).provider_message_id,
		null,
	);
});

test("JMAP compose for the app: a listed recipient is refused until the app confirms it, and the app may read the list", async (t) => {
	const { env, database } = await fixture(t);
	Object.assign(env, { OUTBOUND_QUEUE: { send: async () => undefined }, AGENT_QUEUE: { send: async () => undefined } });
	database.db.exec(`
		INSERT INTO email_suppressions (id, user_id, address, reason, created_at, updated_at) VALUES
			('sup-1', 'user-1', 'sam@sender.test', 'bounce', 1, 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, created_at) VALUES
			('draft-1', 'user-1', 'mailbox-1', 'outbound', 'owner@example.com', 'sam@sender.test', 'Hi', 'Hi', 'draft', 1);
	`);
	const reader = await signedIn(env, { scopes: ["mail:read"] });
	const { tokens } = await signedIn(env, { scopes: ["mail:read", "mail:send"] });
	const submit = (confirmed) =>
		jmap(env, tokens.access_token, [
			[
				"EmailSubmission/set",
				{
					create: {
						s: {
							emailId: "draft-1",
							identityId: "mailbox-1~owner@example.com",
							...(confirmed ? { confirmedSuppressed: confirmed } : {}),
						},
					},
				},
				"0",
			],
		]).then((response) => response.json());
	const refused = (await submit()).methodResponses[0][1].notCreated.s;
	assert.equal(refused.type, "invalidRecipients");
	assert.deepEqual(refused.invalidRecipients, ["sam@sender.test"]);
	assert.equal((await submit(["other@sender.test"])).methodResponses[0][1].notCreated.s.type, "invalidRecipients");
	// Confirmed, the send passes the list and goes on to the next check (no sending set up here).
	const confirmed = (await submit(["SAM@sender.test"])).methodResponses[0][1].notCreated.s;
	assert.equal(confirmed.type, "forbidden");
	assert.doesNotMatch(confirmed.description, /bounced/);

	// The bounce list the composer marks recipients with (`GET /api/suppressions` asks for mail:send).
	const guard = (token) => m.requireSessionOrAppUser(env, request(`${ISSUER}/api/suppressions`, token), "mail:send");
	assert.equal((await guard(tokens.access_token)).user?.id, "user-1");
	assert.equal((await guard(reader.tokens.access_token)).error?.status, 403);
});

/**
 * An event stream on mocked timers (and clock): `step` moves ten seconds, the stream's `ping`, and reads what came,
 * the next event or null once the stream closed.
 */
async function eventStream(t, env, credential, ping = 10) {
	const decoder = new TextDecoder();
	const headers = credential.startsWith("Basic ") ? { Authorization: credential } : {};
	const response = await m.handleJmapRequest(
		request(`${ISSUER}/jmap/eventsource?ping=${ping}`, credential.startsWith("Basic ") ? null : credential, {
			headers,
		}),
		env,
	);
	assert.equal(response.status, 200);
	const reader = response.body.getReader();
	const next = async () => {
		const { done, value } = await reader.read();
		return done ? null : decoder.decode(value);
	};
	return {
		first: next,
		step: async () => {
			t.mock.timers.tick(10_000);
			return next();
		},
		/**
		 * Moves the clock and reads what came within `wait` ms of real time, else "nothing". The re-check a tick starts
		 * hashes the token and reads the database, which under coverage and a loaded runner takes more than a fixed
		 * number of event loop turns, so the wait is measured on the real clock (only `Date` and the timers are mocked)
		 * and ends as soon as the stream answers.
		 */
		after: async (ms, wait = 250) => {
			t.mock.timers.tick(ms);
			let answered = false;
			const read = next().finally(() => {
				answered = true;
			});
			const quiet = (async () => {
				const until = performance.now() + wait;
				while (!answered && performance.now() < until) await new Promise((resolve) => setImmediate(resolve));
				return "nothing";
			})();
			return Promise.race([read, quiet]);
		},
	};
}

test("the JMAP event stream ends within a minute once the app token behind it is revoked, expired or its user disabled", async (t) => {
	const { env, database } = await fixture(t);
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });

	// A live token keeps the stream going: the states, then pings, also past its re-checks.
	const { client, tokens } = await signedIn(env, { scopes: ["mail:read"] });
	const live = await eventStream(t, env, tokens.access_token);
	assert.match(await live.first(), /^event: state\n/);
	for (let i = 0; i < 7; i++) assert.match(await live.step(), /^event: ping\n/);

	// Revoked: pings until the next re-check, at most a minute later, which closes it.
	const revoked = await signedIn(env, { client, scopes: ["mail:read"] });
	const stream = await eventStream(t, env, revoked.tokens.access_token);
	assert.match(await stream.first(), /^event: state\n/);
	await m.revokeToken(env, revoked.tokens.refresh_token, client.id);
	const after = [];
	for (let event = await stream.step(); event !== null; event = await stream.step()) after.push(event);
	assert.equal(after.length, 5, "five pings at 10 to 50 s, then the 60 s re-check closes it");

	// A client asking for an hour between pings still gets its revoked token's stream closed after a minute: the
	// re-check has a timer of its own.
	const slow = await signedIn(env, { client, scopes: ["mail:read"] });
	const quiet = await eventStream(t, env, slow.tokens.access_token, 3600);
	assert.match(await quiet.first(), /^event: state\n/);
	await m.revokeToken(env, slow.tokens.refresh_token, client.id);
	assert.equal(await quiet.after(50_000), "nothing", "no event and no check before a minute");
	assert.equal(await quiet.after(10_000, 10_000), null, "closed by the 60 s re-check, long before the next ping");

	// Expired: the access token's hour is over. Disabled account.
	for (const end of [
		() => database.db.exec("UPDATE mcp_oauth_tokens SET expires_at = 1 WHERE kind = 'access'"),
		() => database.db.exec("UPDATE users SET disabled = 1 WHERE id = 'user-1'"),
	]) {
		const signed = await signedIn(env, { client, scopes: ["mail:read"] });
		const ending = await eventStream(t, env, signed.tokens.access_token);
		assert.match(await ending.first(), /^event: state\n/);
		end();
		let events = 0;
		while ((await ending.step()) !== null) events++;
		assert.equal(events, 5);
	}
});

test("the JMAP event stream re-checks an API key or app password by id, without bcrypt, at most once a minute", async (t) => {
	const { env, database } = await fixture(t);
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
	const KEY = "ep_streamkey123";
	const PASSWORD = "ep_streampass12";
	const insertKey = database.db.prepare(
		"INSERT INTO api_keys (id, user_id, name, prefix, key_hash, scopes, created_at) VALUES (?, 'user-1', ?, ?, ?, '[\"jmap\"]', 1)",
	);
	insertKey.run("key-stream", "Key", KEY.slice(0, 12), bcrypt.hashSync(KEY, 4));
	insertKey.run("key-password", "App password", PASSWORD.slice(0, 12), bcrypt.hashSync(PASSWORD, 4));
	// Count bcrypt compares and the key lookups the stream makes.
	const compareSync = bcrypt.compareSync;
	let compares = 0;
	bcrypt.compareSync = (...args) => {
		compares++;
		return compareSync(...args);
	};
	t.after(() => {
		bcrypt.compareSync = compareSync;
	});
	const prepare = database.prepare.bind(database);
	let keyLookups = 0;
	database.prepare = (sql) => {
		if (/from "api_keys"/i.test(sql)) keyLookups++;
		return prepare(sql);
	};

	const stream = await eventStream(t, env, KEY);
	assert.match(await stream.first(), /^event: state\n/);
	assert.equal(compares, 1, "the sign-in itself");
	const opened = keyLookups;
	for (let i = 0; i < 5; i++) assert.match(await stream.step(), /^event: ping\n/);
	assert.equal(keyLookups, opened, "no re-check before a minute, whatever the ping");
	assert.match(await stream.step(), /^event: ping\n/);
	assert.equal(keyLookups, opened + 1, "one re-check at 60 s");
	for (let i = 0; i < 5; i++) await stream.step();
	assert.equal(keyLookups, opened + 1);
	assert.equal(compares, 1, "re-checks never run bcrypt");

	// The key is deleted: the next re-check closes the stream.
	database.db.exec("DELETE FROM api_keys WHERE id = 'key-stream'");
	let events = 0;
	while ((await stream.step()) !== null) events++;
	assert.ok(events <= 1, `closed at the next re-check, after ${events} pings`);
	assert.equal(compares, 1);

	// An app password (HTTP Basic) whose jmap scope is taken away, and one whose user is disabled, close it too.
	const basic = `Basic ${btoa(`owner@example.com:${PASSWORD}`)}`;
	for (const end of [
		() => database.db.exec("UPDATE api_keys SET scopes = '[\"read\"]' WHERE id = 'key-password'"),
		() => database.db.exec("UPDATE users SET disabled = 1 WHERE id = 'user-1'"),
	]) {
		database.db.exec("UPDATE api_keys SET scopes = '[\"jmap\"]' WHERE id = 'key-password'");
		database.db.exec("UPDATE users SET disabled = 0 WHERE id = 'user-1'");
		const password = await eventStream(t, env, basic);
		assert.match(await password.first(), /^event: state\n/);
		end();
		let pings = 0;
		while ((await password.step()) !== null) pings++;
		assert.equal(pings, 5);
	}
	assert.equal(compares, 3, "one compare per stream opened, none for its re-checks");
});

test("requireSessionOrAppUser takes an app token with the scope, and answers 401 or 403 with the app challenge", async (t) => {
	const { env } = await fixture(t);
	const { tokens } = await signedIn(env, { scopes: ["mail:read"] });
	const url = `${ISSUER}/api/remote-images?message=message-1&url=x`;
	const ok = await m.requireSessionOrAppUser(env, request(url, tokens.access_token), "mail:read");
	assert.equal(ok.error, null);
	assert.equal(ok.user.id, "user-1");
	assert.deepEqual(ok.app.scopes, ["mail:read"]);
	const narrow = await m.requireSessionOrAppUser(env, request(url, tokens.access_token), "mail:send");
	assert.equal(narrow.error.status, 403);
	assert.match(narrow.error.headers.get("WWW-Authenticate"), /error="insufficient_scope", scope="mail:send"/);
	const bad = await m.requireSessionOrAppUser(env, request(url, "kite_at_nope"), "mail:read");
	assert.equal(bad.error.status, 401);
	assert.match(bad.error.headers.get("WWW-Authenticate"), /oauth-protected-resource\/app", error="invalid_token"/);
});
