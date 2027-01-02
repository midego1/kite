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
import { endLocalCopyOf, wipeLocalCopy } from "@/lib/local-copy/local-copy";
import { t } from "@/lib/i18n/translator";
import {
	agreeTabAccount,
	beginUnfinishedWork,
	canStartOver,
	checkTabAccount,
	disproveTabAccount,
	forgetSavedText,
	hasAccountMoved,
	hasLeftAccount,
	hasOpenMessageOrUpload,
	hasSignedOut,
	isOnAppPage,
	isTabAccountDisproved,
	leaveOldAddress,
	LEGACY_SESSION_KEY,
	SESSION_STORAGE_KEY,
	settleTabAccount,
	signOutDone,
	signOutTabAccount,
	tabAccount,
	trackWrite,
	untilSameAccount,
} from "./tab-account";
import type { AuthFetchOptions, AuthSessionChangedDetail, AuthSessionResponse } from "./client-types";

// The session token lives only in the httpOnly ep_session cookie. The browser keeps
// the active user id (not a secret) so tabs and caches can tell when the account changed.
const LEGACY_TOKEN_STORAGE_KEY = "kite-session-token";
/**
 * localStorage: the session key is gone because the person signed out, which holds also when the server never heard of
 * it. Without it a missing key is an accident the server's word puts right.
 */
const SIGNED_OUT_STORAGE_KEY = "kite-signed-out";
export const AUTH_SESSION_CHANGED_EVENT = "kite:auth-session-changed";
/** The cached `/api/auth/me` answer may be out of date after a successful account-related write. */
export const AUTH_ME_STALE_EVENT = "kite:auth-me-stale";

function dispatchAuthSessionChanged(authenticated: boolean, startOver = false): void {
	if (typeof window === "undefined") return;
	window.dispatchEvent(
		new CustomEvent<AuthSessionChangedDetail>(AUTH_SESSION_CHANGED_EVENT, {
			detail: { authenticated, startOver },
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

function writeSessionKey(userId: string): void {
	localStorage.setItem(SESSION_STORAGE_KEY, userId);
	localStorage.removeItem(SIGNED_OUT_STORAGE_KEY);
}

/**
 * This tab took `userId`'s session: it signed in, or switched the account itself. A page of the app on screen starts
 * over as that user (`startOver`): everything in it mounts again and asks for the new account's data. Nothing on it
 * may rely on being drawn again by chance, or the old account's mail stays there under the new name.
 */
export function setClientSessionKey(userId: string): void {
	const previous = getClientSessionKey();
	const shown = tabAccount();
	writeSessionKey(userId);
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
	if (previous === userId && shown === null) return;
	const startOver = isOnAppPage();
	// Before the page mounts again: it would ask for the other account's open message.
	if (startOver) leaveOldAddress();
	dispatchAuthSessionChanged(true, startOver);
}

/** A change of the key made here without a reset: what listens for another tab's change (realtime, settings) hears it. */
function announceSessionKey(userId: string): void {
	if (typeof StorageEvent === "undefined") return;
	window.dispatchEvent(new StorageEvent("storage", { key: SESSION_STORAGE_KEY, newValue: userId }));
}

/** Whether the key is missing although this tab's own user, whom the server just named, never signed out. */
function isKeyLost(user: string): boolean {
	if (tabAccount() !== user) return false;
	return isTabAccountDisproved() || (hasAccountMoved() && localStorage.getItem(SIGNED_OUT_STORAGE_KEY) === null);
}

/**
 * The server answered for `user`; `believed` is the session key as it was when the request left. A switch whose tab
 * closed halfway changed the cookie and never the key: the key is put right here, unless it changed meanwhile (then
 * another tab knows better than this answer). A key that is not there says nothing wrong and stays away, except in a
 * tab that is covered because it went missing: there it comes back when the server names the tab's own user, unless
 * the person signed out and the server never heard of that (it does once the server itself knew no session since).
 *
 * A tab that shows another account is told. One that only just started, from mail kept in this browser, starts over
 * in place as `user`: nothing of the other account stays on screen, and the page is not loaded twice.
 */
export function confirmSessionUser(user: string, believed: string | null): void {
	const current = getClientSessionKey() === believed;
	const startOver = tabAccount() !== null && tabAccount() !== user && canStartOver();
	if (current && believed !== user && (believed !== null || isKeyLost(user))) {
		if (believed !== null) void endLocalCopyOf(believed);
		try {
			writeSessionKey(user);
		} catch {
			// Without storage there is no key to correct.
		}
		// Before anyone hears of it: this page is `user`'s from here on.
		if (startOver) settleTabAccount(user);
		if (believed !== null && believed !== LEGACY_SESSION_KEY) {
			clearUserTimeZonePreference();
			forgetLoadedAvatars();
			clearStartPlan();
		}
		announceSessionKey(user);
	}
	if (startOver && tabAccount() === user) {
		// Before the page mounts again: it would ask for the other account's open message.
		leaveOldAddress();
		dispatchAuthSessionChanged(true, true);
	} else if (tabAccount() === null) settleTabAccount(user);
	else if (tabAccount() !== user) disproveTabAccount(user);
	else if (current) agreeTabAccount();
}

/**
 * The server knows no session any more, and this tab has unfinished work: it stays as it is, and the other tabs hear
 * that nobody is signed in. `believed` is the session key the answer was asked with.
 */
export function keepSignedOutTab(believed: string | null): void {
	void wipeLocalCopy();
	if (getClientSessionKey() === believed) localStorage.removeItem(SESSION_STORAGE_KEY);
	disproveTabAccount();
}

/**
 * `signedOut`: the person asked for it, so no later answer of the server brings the key back. `believed` is the key as
 * a refused request was sent with: one written since is another tab's sign-in and stays.
 */
export function clearClientSessionKey(signedOut = false, believed?: string | null): void {
	if (signedOut) localStorage.setItem(SIGNED_OUT_STORAGE_KEY, "1");
	if (believed === undefined || getClientSessionKey() === believed) localStorage.removeItem(SESSION_STORAGE_KEY);
	localStorage.removeItem(LEGACY_TOKEN_STORAGE_KEY);
	clearUserTimeZonePreference();
	forgetLoadedAvatars();
	signOutTabAccount();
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

/** A switch or a sign-out holds the page until it is answered: after this long it is given up. */
export const ACCOUNT_REQUEST_LIMIT_MS = 6_000;

let sessionUserRequest: Promise<string | null | undefined> | null = null;

/**
 * Whose session the cookie is, asked after a 401: null for nobody, undefined when no answer came (offline, or the page
 * is being left). Requests refused together share one question.
 */
export function askSessionUser(): Promise<string | null | undefined> {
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

/**
 * 401 answers the session is not ended for: the server could not be asked about them (`unexplained`), or it named this
 * tab's own user right after (`stray`, for instance when another tab switched away and back meanwhile).
 */
const spared = new WeakMap<Response, "unexplained" | "stray">();

/**
 * Asks the server who is signed in and tells the tab: for requests sent without authFetch, and for a tab that waits
 * for its account. True, and nothing told, when the session is `expected`'s: the caller changes the account itself.
 */
export async function checkSessionUser(expected?: string): Promise<boolean> {
	if (tabAccount() === null) return false;
	const believed = getClientSessionKey();
	const user = await askSessionUser();
	if (user && user === expected) return true;
	if (user) confirmSessionUser(user, believed);
	else if (user === null && (hasAccountMoved() || hasOpenMessageOrUpload())) keepSignedOutTab(believed);
	return false;
}

/**
 * Whether `response` was meant for another user than `shown`, the account the tab showed when it asked. The server
 * names the user of mail answers, and refuses a request that expected another user as if nobody were signed in.
 */
async function isForAnotherUser(response: Response, shown: string | null, believed: string | null): Promise<boolean> {
	// This tab took another account meanwhile: whatever the answer is, it is the account's it left.
	if (hasLeftAccount(shown)) return true;
	let named: string | null | undefined = response.headers.get(ANSWER_USER_HEADER);
	if (!named && response.status === 401 && shown !== null) {
		named = await askSessionUser();
		if (named === undefined) spared.set(response, "unexplained");
		else if (named !== null && named === tabAccount()) spared.set(response, "stray");
		// Another request, or another tab, found out meanwhile.
		if (!named) return hasAccountMoved();
	}
	if (!named) return false;
	if (named !== tabAccount()) confirmSessionUser(named, believed);
	// Also when the tab started over as `named` just now: the answer was the other account's.
	return named !== tabAccount() || (shown !== null && shown !== named);
}

/** The code of a write that was refused here because this tab's account is not signed in now. */
const ACCOUNT_CHANGED = "ACCOUNT_CHANGED";

/** Whether `body` says that the write never left: it says nothing about what it was asked to change. */
export function isAccountChanged(body: { code?: unknown }): boolean {
	return body.code === ACCOUNT_CHANGED;
}

/**
 * A request this tab cannot make while another account is signed in: a read waits for its account, a write is refused.
 * One of an account this tab has left or signed out of is never answered, reads and writes alike: what would follow
 * from the answer (a list, a notice, a next request) would be the old account's under the new one's name.
 */
async function forAnotherTime(
	input: RequestInfo | URL,
	init: AuthFetchOptions,
	shown: string | null,
): Promise<Response> {
	if (init.waitForAccount || isRead(input, init.method) || hasLeftAccount(shown) || hasSignedOut()) {
		await untilSameAccount(init.signal, shown ?? undefined);
		return authFetch(input, init);
	}
	checkTabAccount();
	const error =
		getClientSessionKey() === null
			? t("Nothing was saved or sent: you are signed out.")
			: t("Nothing was saved or sent: another account is signed in now.");
	return Response.json({ error, code: ACCOUNT_CHANGED }, { status: 409 });
}

/** Whether `response` asked for a fresh proof and the person gave it; null when the tab took another account meanwhile. */
async function isProvenNow(response: Response): Promise<boolean | null> {
	if (typeof window === "undefined") return false;
	const challenge = await stepUpChallengeOf(response);
	if (!challenge) return false;
	const shown = tabAccount();
	const proved = await requestStepUp(challenge);
	return hasLeftAccount(shown) ? null : proved;
}

/**
 * The server knows no session any more: on to sign-in, unless that would take unfinished work with it (then true).
 * Also true, and nothing done, when the tab signed out itself, another refusal said the same or somebody signed in
 * since: going to sign-in again would load that page twice, with what was typed in it.
 */
async function endSession(
	believed: string | null,
	shown: string | null,
	signal?: AbortSignal | null,
): Promise<boolean> {
	await signOutDone(signal);
	if (shown !== tabAccount() || hasSignedOut()) return true;
	if (tabAccount() !== null && hasOpenMessageOrUpload()) {
		// The notice offers sign-in instead (account-changed-notice.tsx).
		keepSignedOutTab(believed);
		return true;
	}
	clearClientSessionKey(false, believed);
	// This full navigation can beat AuthGuard's own redirect (which ends the kite's return), so the marker is
	// cleared here too; otherwise the sign-in page would start with the scene.
	endReloadReturn();
	// A page opened without a session was brought there by its guard, maybe long before this answer came.
	if (window.location.pathname !== "/login") window.location.assign("/login");
	return false;
}

/** Sends the request as this tab's account; null when it met another account's session instead (`forAnotherTime`). */
async function sendAsTabAccount(
	input: RequestInfo | URL,
	{ anyAccount = false, headers, ...init }: Omit<AuthFetchOptions, "redirectOnUnauthorized" | "stepUp">,
	onRefused: () => void,
): Promise<Response | null> {
	if (!anyAccount && hasAccountMoved()) {
		onRefused();
		return null;
	}
	const shown = tabAccount();
	const believed = typeof window === "undefined" ? null : getClientSessionKey();
	const sent = send(input, headers, init, anyAccount);
	const response = await (isRead(input, init.method) ? sent : trackWrite(sent)).catch((error: unknown) => {
		// A failure of the account this tab left is no more its news than an answer (forAnotherTime).
		if (anyAccount || init.signal?.aborted || !hasLeftAccount(shown)) throw error;
		return null;
	});
	if (!response) return null;
	if (response.ok && !isRead(input, init.method)) forgetSavedText(init.body);
	if (anyAccount || typeof window === "undefined") return response;
	// Before the tab hears of it, so it does not leave while this write still has to be done.
	if (response.status === 401) onRefused();
	return (await isForAnotherUser(response, shown, believed)) ? null : response;
}

export async function authFetch(input: RequestInfo | URL, init: AuthFetchOptions = {}): Promise<Response> {
	// Without an account it could only be refused. The page is about to go, but what is still on it can ask once more.
	if (init.redirectOnUnauthorized !== false && hasSignedOut()) return forAnotherTime(input, init, null);
	if (!init.waitForAccount) return request(input, init);
	// Once refused, a write that waits is unfinished work by itself, also after the composer it came from closed.
	let endWork: (() => void) | null = null;
	try {
		return await request(input, init, () => {
			endWork ??= beginUnfinishedWork();
		});
	} finally {
		(endWork as (() => void) | null)?.();
	}
}

/** Refused although the session is this tab's: what would have waited for the account is asked for once more. */
function isAskedAgain(response: Response, input: RequestInfo | URL, init: AuthFetchOptions): boolean {
	return spared.get(response) === "stray" && (!!init.waitForAccount || isRead(input, init.method));
}

/** Whether `response` says that the browser's session is over, with nothing to say otherwise. */
function saysSessionEnded(response: Response): boolean {
	return response.status === 401 && typeof window !== "undefined" && !spared.has(response);
}

async function request(
	input: RequestInfo | URL,
	init: AuthFetchOptions,
	onRefused: () => void = () => {},
	resent = false,
): Promise<Response> {
	const { redirectOnUnauthorized = true, stepUp = true, waitForAccount: _waitForAccount, ...requestInit } = init;
	const shown = tabAccount();
	const believed = getClientSessionKey();
	const response = await sendAsTabAccount(input, requestInit, onRefused);
	if (!response) return forAnotherTime(input, init, shown);
	if (!resent && isAskedAgain(response, input, init)) return request(input, init, onRefused, true);

	// A sensitive change needs the person to confirm it is them first: ask once, then send the same request again.
	if (stepUp && !(input instanceof Request) && canResend(requestInit.body)) {
		const proven = await isProvenNow(response);
		if (proven === null) return forAnotherTime(input, init, shown);
		if (proven) return authFetch(input, { ...init, stepUp: false });
	}

	if (redirectOnUnauthorized && saysSessionEnded(response) && (await endSession(believed, shown, init.signal)))
		return forAnotherTime(input, init, shown);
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
