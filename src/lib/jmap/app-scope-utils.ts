import type { AppOAuthScope } from "@/lib/mcp/oauth/utils";

/** The part of the JMAP caller these rules read: an app token carries `app`, a key or app password does not. */
type Caller = { app?: { scopes: readonly AppOAuthScope[] } };

/**
 * The app scope a core JMAP method needs. Methods not listed only read, which `mail:read` (part of every app token)
 * covers. `Email/set` is checked per object instead (`emailSetGate`), since one call can create drafts and move mail.
 * `Email/copy` and `Email/parse` are not implemented yet; their scopes are set now so that implementing them cannot
 * quietly widen what an app token may do: copying files mail into another mailbox, parsing only reads a blob.
 */
const METHOD_SCOPES: Readonly<Record<string, AppOAuthScope>> = {
	"Mailbox/set": "mail:organize",
	"Email/copy": "mail:organize",
	"Email/parse": "mail:read",
	"Email/import": "mail:send",
	"Identity/set": "mail:send",
	"EmailSubmission/set": "mail:send",
};

/** Core methods an app token may call; anything else (module methods today) is refused for it. */
const CORE_METHODS = new Set([
	"Core/echo",
	"Mailbox/get",
	"Mailbox/query",
	"Mailbox/changes",
	"Mailbox/queryChanges",
	"Mailbox/set",
	"Thread/get",
	"Thread/changes",
	"Email/get",
	"Email/query",
	"Email/changes",
	"Email/queryChanges",
	"Email/set",
	"Email/copy",
	"Email/import",
	"Email/parse",
	"SearchSnippet/get",
	"Identity/get",
	"Identity/changes",
	"Identity/set",
	"EmailSubmission/get",
	"EmailSubmission/query",
	"EmailSubmission/changes",
	"EmailSubmission/queryChanges",
	"EmailSubmission/set",
]);

/**
 * Whether the caller may do what `scope` covers. API keys with the `jmap` scope and app passwords may do everything
 * JMAP offers, as before; an app token only what its grant holds.
 */
export function jmapCallerMay(caller: Caller, scope: AppOAuthScope): boolean {
	return !caller.app || caller.app.scopes.includes(scope);
}

/**
 * @public Exercised by the unit tests. The method error an app token gets for calling `name` without the scope it
 * needs (RFC 8620 §3.6.2 `forbidden`), or null when it may call it. Keys and app passwords are never refused here.
 */
export function jmapMethodRefusal(caller: Caller, name: string): { type: "forbidden"; description: string } | null {
	if (!caller.app) return null;
	if (!CORE_METHODS.has(name))
		return { type: "forbidden", description: "Apps signed in with OAuth cannot call this method" };
	const scope = METHOD_SCOPES[name];
	if (scope && !caller.app.scopes.includes(scope))
		return { type: "forbidden", description: `This app was not allowed ${scope}` };
	return null;
}

/** The SetError for an object of a part the caller may not touch. */
function scopeSetError(scope: AppOAuthScope) {
	return { type: "forbidden", description: `This app was not allowed ${scope}` } as const;
}

/**
 * What an `Email/set` call may touch: creating writes a draft (`mail:send`), updating and destroying organize
 * (`mail:organize`), except that an app writing drafts may discard its own drafts. `create` and `update` are the
 * SetError to answer per object, or null when allowed.
 */
export function emailSetGate(caller: Caller) {
	const mayWrite = jmapCallerMay(caller, "mail:send");
	const mayOrganize = jmapCallerMay(caller, "mail:organize");
	return {
		create: mayWrite ? null : scopeSetError("mail:send"),
		update: mayOrganize ? null : scopeSetError("mail:organize"),
		mayDestroy: (row: { status: string }) => mayOrganize || (mayWrite && row.status === "draft"),
	};
}

/** The sender check of a JMAP draft or submission, with the connected accounts an app with `mail:send` may use. */
export function jmapSender(caller: Caller & { userId: string }, from: string, mailboxId: string) {
	return { userId: caller.userId, from, mailboxId, connectedAccounts: jmapSendsAsConnected(caller) };
}

/**
 * Whether From may be one of the user's connected accounts (spec §7.3): the signed-in composer, and since the macOS
 * plan's decision 8 an app token holding `mail:send`. API keys, app passwords, MCP and automations never.
 */
export function jmapSendsAsConnected(caller: Caller): boolean {
	return !!caller.app?.scopes.includes("mail:send");
}
