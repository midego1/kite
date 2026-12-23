"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { switchBrowserAccount } from "@/lib/auth/accounts-client";
import { getClientSessionKey } from "@/lib/auth/client";
import { AUTH_ME_QUERY_KEY } from "@/lib/auth/me-client";
import type { AuthMeResponse } from "@/lib/auth/me-client-types";
import { loadSignedInAccount, subscribeToTabAccount, tabAccount, tabAccountState } from "@/lib/auth/tab-account";
import { useT } from "@/lib/i18n/use-t";
import { saveUserTimeZonePreference } from "@/lib/time/client";

/** An open dialog closes on a press or focus outside it; the notice is outside, and must not cost what is typed there. */
function keepDialogsOpen(node: HTMLElement | null) {
	const stop = (event: Event) => event.stopPropagation();
	for (const type of ["pointerdown", "mousedown", "touchstart", "focusin"]) node?.addEventListener(type, stop);
}

/**
 * Shown while this tab has unfinished work and another tab signed in, switched or signed out (tab-account.ts). It
 * leaves the page readable, so nothing typed is lost, and offers the way back to this tab's account or on without it.
 */
export function AccountChangedNotice() {
	const t = useT();
	const client = useQueryClient();
	const state = useSyncExternalStore(subscribeToTabAccount, tabAccountState, () => "same");
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState(false);
	const shown = state === "held" || state === "stuck";

	useEffect(() => {
		if (state !== "same") return;
		// eslint-disable-next-line react-hooks/set-state-in-effect
		setFailed(false);
		// Back again: the other account's time zone took this one's place in the browser.
		const user = client.getQueryData<AuthMeResponse | null>(AUTH_ME_QUERY_KEY)?.user;
		if (user && user.id === tabAccount()) saveUserTimeZonePreference(user.id, user.timeZone ?? null);
	}, [client, state]);

	if (!shown) return null;
	const email = client.getQueryData<AuthMeResponse | null>(AUTH_ME_QUERY_KEY)?.user?.email ?? t("your account");
	const signedOut = getClientSessionKey() === null;

	async function goBack() {
		const user = tabAccount();
		if (!user) return;
		setBusy(true);
		const error = await switchBrowserAccount(user).catch(() => "failed");
		setBusy(false);
		setFailed(error !== null);
	}

	return createPortal(
		<div
			ref={keepDialogsOpen}
			role="alertdialog"
			aria-labelledby="account-changed-title"
			aria-describedby="account-changed-text"
			className="pointer-events-auto fixed inset-x-4 top-4 z-[120] mx-auto max-w-xl rounded-lg border border-neutral-200 bg-white p-4 text-sm text-neutral-900 shadow-lg"
		>
			<p id="account-changed-title" className="font-semibold">
				{signedOut ? t("You are signed out") : t("Another account is signed in now")}
			</p>
			<p id="account-changed-text" className="mt-1 text-neutral-700">
				{t(
					"This tab still has something unfinished for {email}. It stays here, and nothing is saved or sent until that account is signed in again.",
					{ email },
				)}
			</p>
			<div className="mt-3 flex flex-wrap gap-2">
				{signedOut || failed ? (
					<Button asChild size="sm">
						<a href="/login?add=1" target="_blank" rel="noopener">
							{t("Sign in again")}
						</a>
					</Button>
				) : (
					<Button size="sm" disabled={busy} onClick={() => void goBack()}>
						{t("Go back to {email}", { email })}
					</Button>
				)}
				<Button size="sm" variant="outline" onClick={loadSignedInAccount}>
					{t("Discard and continue")}
				</Button>
			</div>
		</div>,
		document.body,
	);
}
