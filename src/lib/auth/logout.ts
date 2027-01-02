import {
	ACCOUNT_REQUEST_LIMIT_MS,
	askSessionUser,
	authFetch,
	clearClientSessionKey,
	setClientSessionKey,
} from "@/lib/auth/client";
import { hasLeftAccount, leaveAccount, tabAccount, trackSignOut } from "@/lib/auth/tab-account";
import type { SignOutResult } from "./logout-types";

export async function logoutClientSession(): Promise<SignOutResult> {
	const account = tabAccount();
	// Signing out goes on, also when the last words of a message could not be saved.
	return leaveAccount(async () => {
		// A switch finished while the last words were saved: this was meant for the account that is gone already.
		if (hasLeftAccount(account)) return "switched";
		return trackSignOut(endSession(account));
	});
}

async function endSession(account: string | null): Promise<SignOutResult> {
	let next: string | null | undefined;
	let confirmed = true;
	try {
		next = await postLogout();
	} catch {
		// Given up, but it may have reached the server: only the server knows whose session this is now.
		next = await askSessionUser();
		if (next && next === account) return "signed-in";
		// Nothing answers: this page still ends, so nobody reads on in it.
		confirmed = next !== undefined;
	}
	clearClientSessionKey(true);
	if (!next) return confirmed ? "signed-out" : "unconfirmed";
	setClientSessionKey(next);
	return "switched";
}

/** The account that took over, or null. Throws when no whole answer came in time. */
async function postLogout(): Promise<string | null> {
	const signal = AbortSignal.timeout(ACCOUNT_REQUEST_LIMIT_MS);
	const response = await authFetch("/api/auth/logout", { method: "POST", redirectOnUnauthorized: false, signal });
	const data = (await response.json().catch(() => null)) as { userId?: string } | null;
	signal.throwIfAborted();
	return data?.userId ?? null;
}
