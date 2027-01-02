"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { switchBrowserAccount, UNANSWERED } from "@/lib/auth/accounts-client";
import { checkSessionUser } from "@/lib/auth/client";
import { AUTH_ME_QUERY_KEY } from "@/lib/auth/me-client";
import type { AuthMeResponse } from "@/lib/auth/me-client-types";
import { loadSignedInAccount, subscribeToTabAccount, tabAccount, tabAccountView } from "@/lib/auth/tab-account";
import type { TabAccountView } from "@/lib/auth/tab-account-types";
import { useT } from "@/lib/i18n/use-t";
import { saveUserTimeZonePreference } from "@/lib/time/client";

const OWN_ACCOUNT: TabAccountView = { state: "same", signedOut: false, heldSend: false };

/** What happens under the cover is not for the page: an open dialog there would close, a shortcut would fire. */
const KEPT_FROM_PAGE = ["pointerdown", "mousedown", "touchstart", "focusin", "keydown"];

/**
 * Covers the page as soon as its account is no longer the browser's (tab-account.ts), so nobody reads one account's
 * mail after it was signed out or switched. A modal dialog, so everything under it, whatever opens later included,
 * can neither be seen nor reached, and nothing typed there is lost. While something is unfinished it offers the way
 * back to this tab's account, or on without it.
 */
export function AccountChangedNotice() {
	const client = useQueryClient();
	const view = useSyncExternalStore(subscribeToTabAccount, tabAccountView, () => OWN_ACCOUNT);
	const back = view.state === "same";

	useEffect(() => {
		if (!back) return;
		// Back again: the other account's time zone took this one's place in the browser.
		const user = client.getQueryData<AuthMeResponse | null>(AUTH_ME_QUERY_KEY)?.user;
		if (user && user.id === tabAccount()) saveUserTimeZonePreference(user.id, user.timeZone ?? null);
	}, [client, back]);

	if (back) return null;
	const email = client.getQueryData<AuthMeResponse | null>(AUTH_ME_QUERY_KEY)?.user?.email;
	return createPortal(<AccountCover view={view} email={email} />, document.body);
}

function AccountCover({ view, email }: { view: TabAccountView; email: string | undefined }) {
	const t = useT();
	const dialog = useRef<HTMLDialogElement>(null);
	const title = useRef<HTMLHeadingElement>(null);
	const waits = view.state === "held" || view.state === "slow" || view.state === "stuck";

	useLayoutEffect(() => {
		const node = dialog.current;
		if (!node) return;
		const stop = (event: Event) => event.stopPropagation();
		// Escape closes a dialog; the cover stays until the account is back or given up.
		const stay = (event: Event) => event.preventDefault();
		const open = () => {
			if (!node.isConnected || node.open) return;
			node.showModal();
			// Not a button: someone in the middle of typing would press it with the next Enter or Space.
			title.current?.focus();
		};
		for (const type of KEPT_FROM_PAGE) node.addEventListener(type, stop);
		node.addEventListener("cancel", stay);
		node.addEventListener("close", open);
		open();
		return () => {
			node.removeEventListener("close", open);
			// Gives the focus back to the field it was taken from.
			node.close();
		};
	}, []);

	// Another tab may sign this account in again without this one hearing of it, so the server is asked as well.
	useEffect(() => {
		if (!waits) return;
		const check = () => {
			if (document.visibilityState === "visible") void checkSessionUser();
		};
		check();
		window.addEventListener("focus", check);
		document.addEventListener("visibilitychange", check);
		return () => {
			window.removeEventListener("focus", check);
			document.removeEventListener("visibilitychange", check);
		};
	}, [waits]);

	return (
		<dialog
			ref={dialog}
			role="alertdialog"
			aria-labelledby="account-changed-title"
			aria-describedby="account-changed-text"
			className="pointer-events-auto fixed inset-0 m-0 h-dvh max-h-none w-dvw max-w-none overflow-y-auto bg-[#f6f8fc] text-neutral-900"
		>
			<div className="flex min-h-full items-center justify-center p-4">
				<div className="w-full max-w-lg rounded-xl border border-neutral-200 bg-white p-6 text-sm shadow-lg">
					<h2
						ref={title}
						id="account-changed-title"
						tabIndex={-1}
						className="text-lg font-semibold tracking-tight focus:outline-none"
					>
						{view.signedOut ? t("You are signed out") : t("Another account is signed in now")}
					</h2>
					<div id="account-changed-text" className="mt-2 space-y-2 text-neutral-700">
						<NoticeText view={view} email={email ?? t("your account")} />
					</div>
					{waits && <NoticeActions view={view} email={email ?? t("your account")} />}
				</div>
			</div>
		</dialog>
	);
}

function NoticeText({ view, email }: { view: TabAccountView; email: string }) {
	const t = useT();
	if (view.state === "stuck")
		return <p>{t("This tab loaded itself several times just now for another account, so it waits for you.")}</p>;
	if (view.state !== "held") return <p>{t("One moment…")}</p>;
	return (
		<>
			<p>
				{t(
					"This tab still has something unfinished for {email}. It is kept, and nothing more is saved or sent until that account is signed in again.",
					{ email },
				)}
			</p>
			{view.heldSend && (
				<p>{t("A message sent here just now still goes out unless you go back in time to undo it.")}</p>
			)}
		</>
	);
}

function NoticeActions({ view, email }: { view: TabAccountView; email: string }) {
	const t = useT();
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string | null>(null);
	const refused = failure !== null && failure !== UNANSWERED;

	async function goBack() {
		const user = tabAccount();
		if (!user) return;
		setBusy(true);
		setFailure(null);
		const error = await switchBrowserAccount(user).catch(() => "failed");
		setBusy(false);
		setFailure(error);
	}

	return (
		<div className="mt-6 flex flex-wrap gap-2">
			{failure === UNANSWERED && (
				<p role="alert" className="w-full">
					{t("The server did not answer. Try again.")}
				</p>
			)}
			{view.signedOut || refused ? (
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
				{view.state === "held" ? t("Discard and continue") : t("Continue")}
			</Button>
		</div>
	);
}
