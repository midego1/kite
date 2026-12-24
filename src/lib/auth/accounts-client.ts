"use client";

import { ACCOUNT_REQUEST_LIMIT_MS, authFetch, checkSessionUser, setClientSessionKey } from "@/lib/auth/client";
import { leaveAccount } from "@/lib/auth/tab-account";

export type BrowserAccount = {
	userId: string;
	email: string;
	name: string;
	hasAvatar: boolean;
	active: boolean;
};

export async function fetchBrowserAccounts(): Promise<BrowserAccount[]> {
	try {
		const res = await authFetch("/api/auth/accounts", { redirectOnUnauthorized: false, cache: "no-store" });
		if (!res.ok) return [];
		return ((await res.json()) as { accounts: BrowserAccount[] }).accounts;
	} catch {
		return [];
	}
}

/** What `switchBrowserAccount` answers when it did not switch, because a message being written is not saved. */
export const UNSAVED_WORK = "UNSAVED_WORK";
/** What it answers when the server did not, and is not known to have switched: the tab stays as it was. */
export const UNANSWERED = "UNANSWERED";

/** Returns an error message (or `UNSAVED_WORK` or `UNANSWERED`), or null once the switch succeeded. */
export async function switchBrowserAccount(userId: string): Promise<string | null> {
	return leaveAccount(async (saved) => {
		if (!saved) return UNSAVED_WORK;
		const refused = await postSwitch(userId).catch(() => UNANSWERED);
		// Given up, but it may have reached the server: only the server knows whose session this is now.
		if (refused !== null && !(refused === UNANSWERED && (await checkSessionUser(userId)))) return refused;
		setClientSessionKey(userId);
		return null;
	});
}

/** Throws when no whole answer came in time. */
async function postSwitch(userId: string): Promise<string | null> {
	const signal = AbortSignal.timeout(ACCOUNT_REQUEST_LIMIT_MS);
	const res = await authFetch("/api/auth/switch", {
		method: "POST",
		anyAccount: true,
		redirectOnUnauthorized: false,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ userId }),
		signal,
	});
	const data = (await res.json().catch(() => ({}))) as { userId?: string; error?: string };
	signal.throwIfAborted();
	return res.ok && data.userId === userId ? null : (data.error ?? "Could not switch account");
}
