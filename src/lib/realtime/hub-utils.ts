import type { RealtimePayload } from "./types";

/**
 * What a realtime socket is bound to, and checked against before the hub sends it anything:
 * - `session`: a browser's sign-in, by its token hash (`sessions.token_hash`);
 * - `app`: a native app's OAuth access token, by its hash (`mcp_oauth_tokens.token_hash`), with its grant's scopes;
 * - `key`: the API key or app password a JMAP event stream opened with, by its `api_keys` id.
 */
type RealtimeCredentialKind = "session" | "app" | "key";

export interface RealtimeCredential {
	kind: RealtimeCredentialKind;
	key: string;
	/** The grant's scopes for `app`; empty otherwise. */
	scopes: string[];
}

/** What the hub keeps on each socket (`serializeAttachment`), and the Node stand-in beside it. */
export interface RealtimeSocketAttachment extends RealtimeCredential {
	userId: string;
}

/**
 * How often the hub looks again while an app or a JMAP event stream is connected: it closes the sockets whose
 * credential ended (a revoked or expired token, a deleted key, a disabled account) and pushes `revision` when the
 * user's mail changed. One check per user, however many devices and streams are open; browser tabs alone never
 * start it, since they ask for the revision themselves.
 */
export const REALTIME_WATCH_MS = 15_000;

/** The headers worker.ts sets on the hub's `/connect` request; whatever the client sent under these names is replaced. */
const REALTIME_HEADERS = {
	user: "X-Kite-Realtime-User",
	key: "X-Kite-Realtime-Session",
	kind: "X-Kite-Realtime-Kind",
	scopes: "X-Kite-Realtime-Scopes",
} as const;

export function setRealtimeHeaders(headers: Headers, userId: string, credential: RealtimeCredential): void {
	headers.set(REALTIME_HEADERS.user, userId);
	headers.set(REALTIME_HEADERS.key, credential.key);
	headers.set(REALTIME_HEADERS.kind, credential.kind);
	headers.set(REALTIME_HEADERS.scopes, credential.scopes.join(" "));
}

const KINDS: readonly RealtimeCredentialKind[] = ["session", "app", "key"];

/** The attachment a `/connect` request asks for, or null when it names no user or key. */
export function readRealtimeHeaders(headers: Headers): RealtimeSocketAttachment | null {
	const userId = headers.get(REALTIME_HEADERS.user);
	const key = headers.get(REALTIME_HEADERS.key);
	if (!userId || !key) return null;
	const kind = headers.get(REALTIME_HEADERS.kind) ?? "session";
	if (!KINDS.includes(kind as RealtimeCredentialKind)) return null;
	const scopes = (headers.get(REALTIME_HEADERS.scopes) ?? "").split(" ").filter(Boolean);
	return { userId, key, kind: kind as RealtimeCredentialKind, scopes };
}

/** A stored attachment, including one a socket accepted before app tokens existed (`{ userId, sessionKey }`). */
export function parseRealtimeAttachment(raw: unknown): RealtimeSocketAttachment | null {
	if (!raw || typeof raw !== "object") return null;
	const value = raw as Partial<RealtimeSocketAttachment> & { sessionKey?: string };
	if (!value.userId) return null;
	if (value.kind && value.key)
		return { userId: value.userId, kind: value.kind, key: value.key, scopes: value.scopes ?? [] };
	return value.sessionKey ? { userId: value.userId, kind: "session", key: value.sessionKey, scopes: [] } : null;
}

/** One credential's identity across kinds, for the set of live ones. */
export const credentialId = (credential: Pick<RealtimeCredential, "kind" | "key">) =>
	`${credential.kind}:${credential.key}`;

/** Whether a socket keeps the hub's watch going: an app or a JMAP stream, never a browser tab. */
export const watchesRevisions = (credential: Pick<RealtimeCredential, "kind">) => credential.kind !== "session";

/**
 * The app scopes a suggestion kind needs: core kinds read mail, Calendar's invitation needs the calendar too, and the
 * kinds other modules declare (Money Watch's `subscription`) never reach an app or a JMAP stream.
 */
const SUGGESTION_SCOPES: Record<string, string[]> = {
	reply: ["mail:read"],
	summary: ["mail:read"],
	phishing: ["mail:read"],
	calendar_invite: ["mail:read", "calendar:read"],
};

function suggestionReaches(payload: { kind?: string }, credential: RealtimeCredential): boolean {
	const scopes = payload.kind ? SUGGESTION_SCOPES[payload.kind] : undefined;
	if (!scopes) return false;
	if (credential.kind === "key") return scopes.length === 1;
	return scopes.every((scope) => credential.scopes.includes(scope));
}

/** The app scope a module's realtime events need; a module without one never reaches an app. */
const MODULE_SCOPES: Record<string, string> = {
	connected_accounts: "mail:read",
	calendar: "calendar:read",
	drive: "drive:read",
};

/**
 * Whether a socket may receive `payload`. A browser session gets everything, as before. An app gets mail events with
 * `mail:read` and a module's events only with that module's read scope (`calendar:read`, `drive:read`). A JMAP stream
 * (an API key or app password) reads mail state only, so it gets mail events and nothing from modules.
 */
export function deliversTo(
	payload: RealtimePayload | { type: string; moduleId?: string; kind?: string },
	credential: RealtimeCredential,
) {
	if (credential.kind === "session") return true;
	if (payload.type === "agent_suggestion") return suggestionReaches(payload, credential);
	const moduleId = "moduleId" in payload ? payload.moduleId : undefined;
	if (moduleId !== undefined) {
		if (credential.kind === "key") return false;
		const scope = MODULE_SCOPES[moduleId];
		return !!scope && credential.scopes.includes(scope);
	}
	return credential.kind === "key" || credential.scopes.includes("mail:read");
}

/** Hub events after which a JMAP event stream reads the mail state again: new mail, an assistant draft, or `revision` changing. */
export function wakesStream(text: string): boolean {
	try {
		const event = JSON.parse(text) as { type?: unknown; changed?: unknown };
		return (
			event.type === "new_message" ||
			event.type === "agent_draft" ||
			(event.type === "revision" && event.changed === true)
		);
	} catch {
		return false;
	}
}
