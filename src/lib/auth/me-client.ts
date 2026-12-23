"use client";

import { BOOT_STALLED_EVENT, markBootPhase } from "@/components/boot-trace-utils";
import { authFetch, confirmSessionUser, getClientSessionKey, keepSignedOutTab } from "@/lib/auth/client";
import {
	confirmLocalCopyUser,
	endLocalCopyOf,
	saveLocalAnswer,
	takeLocalAnswer,
	wipeLocalCopy,
} from "@/lib/local-copy/local-copy";
import { hasAccountMoved, hasOpenMessageOrUpload, startAsKeptAccount, tabAccount } from "@/lib/auth/tab-account";
import { followShortcuts, startingShortcuts } from "@/lib/local-copy/kept-shortcuts";
import { START_SESSION_URL } from "@/lib/start/start-request-utils";
import type { AuthMeResponse } from "./me-client-types";
import { AUTH_ME_TIMEOUT_MS } from "./me-client-utils";

export const AUTH_ME_QUERY_KEY = ["auth", "me"] as const;

/** Sign-in, sign-out and account switches reset the query cache, so this only bounds drift from other tabs. */
export const AUTH_ME_STALE_TIME_MS = 5 * 60_000;

export class AuthMeRequestError extends Error {
	constructor(readonly status: number) {
		super(`Session check failed with ${status}`);
	}
}

/**
 * The request's signal: its timeout, or the boot watchdog's word that the start stalled (BOOT_STALLED_EVENT), which
 * aborts it as a timeout so the query's own retry sends a fresh one. That covers a request that outlives its timeout
 * (a timer that never fires, a connection the browser keeps waiting on). The timeout stays linked for the request's
 * whole life, as a plain timeout signal would, so it still cancels a body nobody reads (a 401); `release` only stops
 * listening for the stall once the answer is in.
 */
function sessionCheckSignal(timeoutMs: number): { signal: AbortSignal; release: () => void } {
	const controller = new AbortController();
	const timeout = AbortSignal.timeout(timeoutMs);
	const onStalled = () => controller.abort(new DOMException("The start stalled", "TimeoutError"));
	const release = () => {
		if (typeof window !== "undefined") window.removeEventListener(BOOT_STALLED_EVENT, onStalled);
	};
	timeout.addEventListener("abort", () => controller.abort(timeout.reason), { once: true });
	if (typeof window !== "undefined") window.addEventListener(BOOT_STALLED_EVENT, onStalled);
	return { signal: controller.signal, release };
}

/** The session whose check made this page start over as its user: the page that mounts again takes it, once. */
let startedOverAs: AuthMeResponse | null = null;

/** Resolves to null when there is no valid session; throws for any other failure. */
export async function fetchAuthMe(timeoutMs = AUTH_ME_TIMEOUT_MS): Promise<AuthMeResponse | null> {
	const { signal, release } = sessionCheckSignal(timeoutMs);
	const shown = tabAccount();
	const asked = getClientSessionKey();
	// Keep the timeout and the stall signal listening until the body is read: authFetch resolves with the headers,
	// and a body that stalls after them must still abort and retry.
	try {
		const response = await authFetch(START_SESSION_URL, {
			redirectOnUnauthorized: false,
			anyAccount: true,
			cache: "no-store",
			signal,
		});
		if (response.status === 401) {
			if (shown !== null && shown === tabAccount() && (hasAccountMoved() || hasOpenMessageOrUpload())) {
				// Going to sign-in would lose what is unfinished here: the tab keeps its page and says so.
				keepSignedOutTab(asked);
				throw new AuthMeRequestError(response.status);
			}
			// The session ended without a sign-out here: mail kept in this browser goes with it.
			void wipeLocalCopy();
			markBootPhase("auth-answered");
			return null;
		}
		if (!response.ok) throw new AuthMeRequestError(response.status);
		const session = (await response.json()) as AuthMeResponse;
		// The boot trace's phase: from here React renders the app with the answer.
		markBootPhase("auth-answered");
		// The server's word on who is signed in: it corrects what a half-finished switch in another tab left behind.
		// An answer from before this tab changed the account itself says nothing any more.
		if (shown === tabAccount()) confirmSessionUser(session.user.id, asked);
		if (shown !== null && shown !== session.user.id && session.user.id === tabAccount()) startedOverAs = session;
		// Never this tab's session: the page keeps showing its own account until it is loaded again.
		if (session.user.id !== tabAccount()) throw new AuthMeRequestError(409);
		// The copy belongs to the user this browser believes is signed in; a session of anyone else ends it.
		// The answer names its own user, so it can only ever be kept as theirs.
		const believed = getClientSessionKey();
		if (session.user.id === believed) {
			confirmLocalCopyUser(believed);
			saveLocalAnswer(START_SESSION_URL, session, believed);
			followShortcuts(believed, session.user.keyboardShortcutsEnabled);
		} else void endLocalCopyOf(believed);
		return session;
	} finally {
		release();
	}
}

/**
 * The session as the local copy holds it (local-copy.ts), for a page that starts from the copy; a plain null without
 * one. It is the signed-in user's own or nothing, and the caller asks the server right after showing it. It says that
 * it is the copy's (`fromLocalCopy`), and names the shortcuts setting as last saved in this browser.
 */
export function localAuthMe(): Promise<AuthMeResponse | null> | null {
	const answered = startedOverAs;
	startedOverAs = null;
	if (answered && answered.user.id === tabAccount()) return Promise.resolve(answered);
	const local = takeLocalAnswer<AuthMeResponse>(START_SESSION_URL);
	if (!local) return null;
	return local.then((session) => {
		if (!session?.user?.id || session.user.id !== getClientSessionKey()) return null;
		// Its requests name this user from here on, never the one a half-finished switch signed in.
		startAsKeptAccount(session.user.id);
		markBootPhase("auth-answered");
		const { user } = session;
		const keyboardShortcutsEnabled = startingShortcuts(user.id, user.keyboardShortcutsEnabled);
		return { ...session, user: { ...user, keyboardShortcutsEnabled }, fromLocalCopy: true };
	});
}
