import { authFetch, clearClientSessionKey, setClientSessionKey } from "@/lib/auth/client";
import { hasLeftAccount, leaveAccount, tabAccount } from "@/lib/auth/tab-account";

/** Returns true when another signed-in account on this browser took over. */
export async function logoutClientSession(): Promise<boolean> {
	const account = tabAccount();
	// Signing out always goes through, also when the last words of a message could not be saved.
	return leaveAccount(async () => {
		// A switch finished while the last words were saved: this was meant for the account that is gone already.
		if (hasLeftAccount(account)) return true;
		return endSession();
	});
}

async function endSession(): Promise<boolean> {
	let nextUserId: string | undefined;
	try {
		const response = await authFetch("/api/auth/logout", {
			method: "POST",
			redirectOnUnauthorized: false,
		});
		nextUserId = ((await response.json().catch(() => null)) as { userId?: string } | null)?.userId;
	} catch {
		// Local logout must complete even when the server request is unavailable.
	} finally {
		clearClientSessionKey(true);
	}
	if (!nextUserId) return false;
	setClientSessionKey(nextUserId);
	return true;
}
