"use client";

import { getUserTimeZone } from "@/lib/time/utils";
import { clearUserTimeZonePreference } from "@/lib/time/client";
import { endReloadReturn } from "@/components/reload-return-utils";
import { forgetLoadedAvatars } from "@/components/progressive-avatar-image-utils";
import { clearAppBadge } from "@/lib/app-badge-utils";
import { changesCurrentAccount, EXPECTED_USER_HEADER } from "./client-utils";
import { canResend, requestStepUp } from "./step-up-client";
import { isStepUpRequired } from "./step-up-utils";
import { clearStartPlan, startAnswer } from "@/lib/start/start-request";
import { ANSWER_USER_HEADER, START_SESSION_URL } from "@/lib/start/start-request-utils";
import { endLocalCopyOf } from "@/lib/local-copy/local-copy";
import {
	checkTabAccount,
	disproveTabAccount,
	hasAccountMoved,
	hasOpenMessageOrUpload,
	LEGACY_SESSION_KEY,
	SESSION_STORAGE_KEY,
	settleTabAccount,
	tabAccount,
	trackWrite,
	untilSameAccount,
} from "./tab-account";
import type { AuthFetchOptions, AuthSessionChangedDetail, AuthSessionResponse } from "./client-types";

// The session token lives only in the httpOnly ep_session cookie. The browser keeps
// the active user id (not a secret) so tabs and caches can tell when the account changed.
const LEGACY_TOKEN_STORAGE_KEY = "kite-session-token";
export const AUTH_SESSION_CHANGED_EVENT = "kite:auth-session-changed";
/** The cached `/api/auth/me` answer may be out of date after a successful account-related write. */
export const AUTH_ME_STALE_EVENT = "kite:auth-me-stale";

function dispatchAuthSessionChanged(authenticated: boolean): void {
	if (typeof window === "undefined") return;
	window.dispatchEvent(
		new CustomEvent<AuthSessionChangedDetail>(AUTH_SESSION_CHANGED_EVENT, {
			detail: { authenticated },
		}),
	);
}

/** A non-secret key identifying the active browser session, or null when signed out. */
export function getClientSessionKey(): string | null {
	if (typeof window === "undefined") return null;
	if (localStorage.getItem(LEGACY_TOKEN_STORAGE_KEY) !== null) {
		localStorage.removeItem(LEGACY_TOKEN_STORAGE_KEY);
		if (localStorage.getItem(SESSION_STORAGE_KEY) === null)
			localStorage.setItem(SESSION_STORAGE_KEY, LEGACY_SESSION_KEY);
	}
	return localStorage.getItem(SESSION_STORAGE_KEY);
}

export function setClientSessionKey(userId: string): void {
	const previous = getClientSessionKey();
	const shown = tabAccount();
	localStorage.setItem(SESSION_STORAGE_KEY, userId);
	if (previous !== userId) {
		clearUserTimeZonePreference();
		forgetLoadedAvatars();
	}
	settleTabAccount(userId);
	if (shown === userId) {
		// Back to the account this tab showed all along: what it holds is that account's own, so nothing is reset.
		if (previous !== userId) announceSessionKey(userId);
		return;
	}
	if (previous !== userId || shown !== null) dispatchAuthSessionChanged(true);
}

/** A change of the key made here without a reset: what listens for another tab's change (realtime, settings) hears it. */
function announceSessionKey(userId: string): void {
	if (typeof StorageEvent === "undefined") return;
	window.dispatchEvent(new StorageEvent("storage", { key: SESSION_STORAGE_KEY, newValue: userId }));
}

/**
 * The server answered for `user`; `believed` is the session key as it was when the request left. A switch whose tab
 * closed halfway changed the cookie and never the key: the key is put right here, unless it changed meanwhile (then
 * another tab knows better than this answer). A key that is not there says nothing wrong and stays away: a sign-out
 * the server never heard of removes it too. A tab that shows another account is told.
 */
export function confirmSessionUser(user: string, believed: string | null): void {
	if (believed !== null && believed !== user && getClientSessionKey() === believed) {
		void endLocalCopyOf(believed);
		try {
			localStorage.setItem(SESSION_STORAGE_KEY, user);
		} catch {
			// Without storage there is no key to correct.
		}
		if (believed !== LEGACY_SESSION_KEY) {
			clearUserTimeZonePreference();
			forgetLoadedAvatars();
			clearStartPlan();
		}
		announceSessionKey(user);
	}
	if (tabAccount() === null) settleTabAccount(user);
	else if (tabAccount() !== user) disproveTabAccount(user);
}

export function clearClientSessionKey(): void {
	localStorage.removeItem(SESSION_STORAGE_KEY);
	localStorage.removeItem(LEGACY_TOKEN_STORAGE_KEY);
	clearUserTimeZonePreference();
	forgetLoadedAvatars();
	settleTabAccount(null);
	void clearAppBadge(navigator);
	dispatchAuthSessionChanged(false);
}

export function getAuthHeaders(headers?: HeadersInit): Headers {
	const nextHeaders = new Headers(headers);
	if (typeof window !== "undefined" && !nextHeaders.has("X-Time-Zone")) {
		nextHeaders.set("X-Time-Zone", getUserTimeZone());
	}
	const shown = tabAccount();
	if (shown !== null) nextHeaders.set(EXPECTED_USER_HEADER, shown);
	return nextHeaders;
}

/** The step-up challenge a 403 carries, read from a copy so the caller can still read the body. */
async function stepUpChallengeOf(response: Response) {
	if (response.status !== 403 || !response.headers.get("Content-Type")?.includes("application/json")) return null;
	const body: unknown = await response
		.clone()
		.json()
		.catch(() => null);
	return isStepUpRequired(body) ? body.stepUp : null;
}

/**
 * The request itself, or, for a plain GET the start-up request already asked for, its answer from there (once).
 * Without such an answer the request leaves in the same tick, as it always did.
 */
function send(
	input: RequestInfo | URL,
	headers: HeadersInit | undefined,
	init: RequestInit,
	anyAccount: boolean,
): Promise<Response> {
	const request = () => {
		const sent = getAuthHeaders(headers);
		if (anyAccount) sent.delete(EXPECTED_USER_HEADER);
		return fetch(input, { ...init, headers: sent });
	};
	const started = startAnswer(input, headers, init);
	return started ? started.then((response) => response ?? request()) : request();
}

function isRead(input: RequestInfo | URL, method: string | undefined): boolean {
	const verb = method ?? (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET");
	return /^(GET|HEAD)$/i.test(verb);
}

let sessionUserRequest: Promise<string | null | undefined> | null = null;

/**
 * Whose session the cookie is, asked after a 401: null for nobody, undefined when no answer came (offline, or the page
 * is being left). Requests refused together share one question.
 */
function askSessionUser(): Promise<string | null | undefined> {
	sessionUserRequest ??= (async () => {
		try {
			const response = await fetch(START_SESSION_URL, { cache: "no-store", signal: AbortSignal.timeout(6_000) });
			if (response.status === 401) return null;
			if (!response.ok) return undefined;
			return ((await response.json()) as { user?: { id?: string } }).user?.id;
		} catch {
			return undefined;
		}
	})().finally(() => {
		sessionUserRequest = null;
	});
	return sessionUserRequest;
}

/** 401 answers the server could not explain: they say nothing certain about the session, so it is not ended for them. */
const unexplained = new WeakSet<Response>();

/** Asks the server who is signed in and tells the tab when that is somebody else (for requests sent without authFetch). */
export async function checkSessionUser(): Promise<void> {
	const believed = getClientSessionKey();
	const user = tabAccount() === null ? null : await askSessionUser();
	if (user) confirmSessionUser(user, believed);
}

/**
 * Whether `response` was meant for another user than `shown`, the account the tab showed when it asked. The server
 * names the user of mail answers, and refuses a request that expected another user as if nobody were signed in.
 */
async function isForAnotherUser(response: Response, shown: string | null, believed: string | null): Promise<boolean> {
	// This tab switched the account itself meanwhile: its own reset deals with what was asked before.
	if (tabAccount() !== shown && shown !== null) return false;
	let named: string | null | undefined = response.headers.get(ANSWER_USER_HEADER);
	if (!named && response.status === 401 && shown !== null) {
		named = await askSessionUser();
		if (named === undefined) unexplained.add(response);
		// Another request, or another tab, found out meanwhile.
		if (!named) return hasAccountMoved();
	}
	if (!named) return false;
	if (named !== tabAccount()) confirmSessionUser(named, believed);
	return named !== tabAccount();
}

/** A request this tab cannot make while another account is signed in: a read waits for its account, a write is refused. */
async function forAnotherTime(input: RequestInfo | URL, init: AuthFetchOptions): Promise<Response> {
	if (init.waitForAccount || isRead(input, init.method)) {
		await untilSameAccount(init.signal);
		return authFetch(input, init);
	}
	checkTabAccount();
	return Response.json(
		{ error: "Nothing was saved or sent: another account is signed in now.", code: "ACCOUNT_CHANGED" },
		{ status: 409 },
	);
}

/** The server knows no session any more: on to sign-in, unless that would take unfinished work with it. */
function endSession(): void {
	if (tabAccount() !== null && hasOpenMessageOrUpload()) {
		// The notice offers sign-in instead (account-changed-notice.tsx).
		localStorage.removeItem(SESSION_STORAGE_KEY);
		disproveTabAccount();
		return;
	}
	clearClientSessionKey();
	// This full navigation can beat AuthGuard's own redirect (which ends the kite's return), so the marker is
	// cleared here too; otherwise the sign-in page would start with the scene.
	endReloadReturn();
	window.location.assign("/login");
}

/** Sends the request as this tab's account; null when it met another account's session instead (`forAnotherTime`). */
async function sendAsTabAccount(
	input: RequestInfo | URL,
	{ anyAccount = false, headers, ...init }: Omit<AuthFetchOptions, "redirectOnUnauthorized" | "stepUp">,
): Promise<Response | null> {
	if (!anyAccount && hasAccountMoved()) return null;
	const shown = tabAccount();
	const believed = typeof window === "undefined" ? null : getClientSessionKey();
	const request = send(input, headers, init, anyAccount);
	const response = await (isRead(input, init.method) ? request : trackWrite(request));
	if (anyAccount || typeof window === "undefined") return response;
	return (await isForAnotherUser(response, shown, believed)) ? null : response;
}

export async function authFetch(input: RequestInfo | URL, init: AuthFetchOptions = {}): Promise<Response> {
	const { redirectOnUnauthorized = true, stepUp = true, waitForAccount: _waitForAccount, ...requestInit } = init;
	const response = await sendAsTabAccount(input, requestInit);
	if (!response) return forAnotherTime(input, init);

	// A sensitive change needs the person to confirm it is them first: ask once, then send the same request again.
	if (stepUp && typeof window !== "undefined" && !(input instanceof Request) && canResend(requestInit.body)) {
		const challenge = await stepUpChallengeOf(response);
		if (challenge && (await requestStepUp(challenge))) return authFetch(input, { ...init, stepUp: false });
	}

	if (response.status === 401 && redirectOnUnauthorized && typeof window !== "undefined" && !unexplained.has(response))
		endSession();
	if (response.ok && typeof window !== "undefined" && changesCurrentAccount(input, requestInit.method)) {
		window.dispatchEvent(new Event(AUTH_ME_STALE_EVENT));
	}

	return response;
}

export async function persistAuthSession(response: Response): Promise<AuthSessionResponse> {
	const data = (await response.json()) as AuthSessionResponse;
	if (response.ok && data.userId) {
		const previous = getClientSessionKey();
		setClientSessionKey(data.userId);
		// A session revoked on the server (restore, password reset, expiry) can leave the
		// same user id behind; signing in again must still drop state cached while signed out.
		if (previous === data.userId) dispatchAuthSessionChanged(true);
	}
	return data;
}
