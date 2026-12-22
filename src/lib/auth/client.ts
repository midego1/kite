"use client";

import { getUserTimeZone } from "@/lib/time/utils";
import { clearUserTimeZonePreference } from "@/lib/time/client";
import { endReloadReturn } from "@/components/reload-return-utils";
import { forgetLoadedAvatars } from "@/components/progressive-avatar-image-utils";
import { clearAppBadge } from "@/lib/app-badge-utils";
import { changesCurrentAccount } from "./client-utils";
import { canResend, requestStepUp } from "./step-up-client";
import { isStepUpRequired } from "./step-up-utils";
import { startAnswer } from "@/lib/start/start-request";
import type { AuthFetchOptions, AuthSessionChangedDetail, AuthSessionResponse } from "./client-types";

// The session token lives only in the httpOnly ep_session cookie. The browser keeps
// the active user id (not a secret) so tabs and caches can tell when the account changed.
const SESSION_STORAGE_KEY = "kite-session-user";
const LEGACY_TOKEN_STORAGE_KEY = "kite-session-token";
const LEGACY_SESSION_KEY = "legacy-session";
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
	localStorage.setItem(SESSION_STORAGE_KEY, userId);
	if (previous !== userId) {
		clearUserTimeZonePreference();
		forgetLoadedAvatars();
	}
	if (previous !== userId) dispatchAuthSessionChanged(true);
}

export function clearClientSessionKey(): void {
	localStorage.removeItem(SESSION_STORAGE_KEY);
	localStorage.removeItem(LEGACY_TOKEN_STORAGE_KEY);
	clearUserTimeZonePreference();
	forgetLoadedAvatars();
	void clearAppBadge(navigator);
	dispatchAuthSessionChanged(false);
}

export function getAuthHeaders(headers?: HeadersInit): Headers {
	const nextHeaders = new Headers(headers);
	if (typeof window !== "undefined" && !nextHeaders.has("X-Time-Zone")) {
		nextHeaders.set("X-Time-Zone", getUserTimeZone());
	}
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
function send(input: RequestInfo | URL, headers: HeadersInit | undefined, init: RequestInit): Promise<Response> {
	const request = () => fetch(input, { ...init, headers: getAuthHeaders(headers) });
	const started = startAnswer(input, headers, init);
	return started ? started.then((response) => response ?? request()) : request();
}

export async function authFetch(input: RequestInfo | URL, init: AuthFetchOptions = {}): Promise<Response> {
	const { redirectOnUnauthorized = true, stepUp = true, headers, ...requestInit } = init;
	const response = await send(input, headers, requestInit);

	// A sensitive change needs the person to confirm it is them first: ask once, then send the same request again.
	if (stepUp && typeof window !== "undefined" && !(input instanceof Request) && canResend(requestInit.body)) {
		const challenge = await stepUpChallengeOf(response);
		if (challenge && (await requestStepUp(challenge))) return authFetch(input, { ...init, stepUp: false });
	}

	if (response.status === 401 && redirectOnUnauthorized && typeof window !== "undefined") {
		clearClientSessionKey();
		// This full navigation can beat AuthGuard's own redirect (which ends the kite's return), so the marker is
		// cleared here too; otherwise the sign-in page would start with the scene.
		endReloadReturn();
		window.location.assign("/login");
	}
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
