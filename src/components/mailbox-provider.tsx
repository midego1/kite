"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import {
	clearMailboxesCache,
	fetchMailboxOptions,
	isFailedMailboxList,
	localMailboxOptions,
	getCachedSemanticSearchAvailable,
	MAILBOXES_CHANGED_EVENT,
	isIdentityMailbox,
	mailboxToShow,
	SELECTED_MAILBOX_STORAGE_KEY,
	ALL_MAILBOXES_HIDDEN_STORAGE_KEY,
	ALL_MAILBOXES_STORAGE_KEY,
} from "./mailbox-provider-utils";
import { AUTH_SESSION_CHANGED_EVENT, getClientSessionKey } from "@/lib/auth/client";
import { tabAccount } from "@/lib/auth/tab-account";
import { PROFILE_NAME_CHANGED_EVENT } from "@/lib/profile/name-client";
import { PROFILE_AVATAR_CHANGED_EVENT } from "@/lib/profile/avatar-client";
import type { ProfileNameChangedDetail } from "@/lib/profile/types";
import { loadWithRetries } from "@/hooks/retry-utils";
import { useStoredState } from "@/hooks/use-stored-state";
import type { SendIdentity } from "@/lib/external-accounts/types";
import { mailboxIdsParam, visibleMailboxIds } from "@/lib/mailboxes/scope-utils";
import { publishStartupStats } from "./startup-stats";

export type MailboxOption = {
	id: string;
	domainId: string;
	localPart: string;
	hostname: string;
	displayName: string | null;
	signature?: string | null;
	autoReplyEnabled?: boolean;
	autoReplySubject?: string;
	autoReplyBody?: string;
	hasAvatar?: boolean;
	type?: "personal" | "shared";
	permission?: "read_only" | "send_as" | "send_on_behalf" | "full_access";
	isPrimary?: boolean;
	/** Its own addresses it can send from; never one on a domain that is switched off. */
	senderAddresses?: string[];
	/** Its own addresses on a domain that is switched off, absent without any. */
	switchedOffAddresses?: string[];
	/** The user's connected addresses that deliver into this mailbox; only `available` ones can be chosen as From. */
	externalIdentities?: SendIdentity[];
	/** Null when the mailbox has no Screener settings (off). */
	screener?: { enabled: boolean; mode: "screener" | "inbox" } | null;
	/** "No AI for this mailbox": its AI features are hidden or explained; the server refuses them either way. */
	aiDisabled?: boolean;
};

type MailboxContextValue = {
	/** The mailbox last chosen; in the All mailboxes view it stays the one Settings and Compose start from. */
	selectedMailbox: MailboxOption | null;
	/** Updates the chosen mailbox; it does not leave the All mailboxes view (use setAllMailboxes). */
	setSelectedMailbox: (mb: MailboxOption | null) => void;
	mailboxes: MailboxOption[];
	isLoading: boolean;
	/** The mail views list every mailbox (minus the filter's hidden ones); only offered with two or more. */
	allMailboxes: boolean;
	setAllMailboxes: (on: boolean) => void;
	hiddenMailboxIds: string[];
	setHiddenMailboxIds: (ids: string[]) => void;
	/** The mailboxes the mail views list right now: the selected one, or the All mailboxes view's. */
	viewMailboxes: MailboxOption[];
	/** The mailbox scope for the message hooks (`setMailboxScopeParam`). */
	mailboxScope: string | null;
	/** Whether search by meaning has anything to do for this install; hides the By meaning chip while it does not. */
	semanticSearchAvailable: boolean;
};

const NO_HIDDEN_MAILBOXES: string[] = [];
const subscribeNever = () => () => {};
const isClient = () => true;
const isServer = () => false;

const MailboxContext = createContext<MailboxContextValue | null>(null);

export function useSelectedMailbox() {
	const ctx = useContext(MailboxContext);
	if (!ctx) throw new Error("useSelectedMailbox must be used within MailboxProvider");
	return ctx;
}

export function MailboxProvider({ children }: { children: ReactNode }) {
	const [mailboxes, setMailboxes] = useState<MailboxOption[]>([]);
	const [selectedMailbox, setSelectedMailboxState] = useState<MailboxOption | null>(null);
	const [isLoading, setIsLoading] = useState(true);
	const [semanticSearchAvailable, setSemanticSearchAvailable] = useState(true);
	const [storedAllMailboxes, setAllMailboxes] = useStoredState(ALL_MAILBOXES_STORAGE_KEY, false);
	const [hiddenMailboxIds, setHiddenMailboxIds] = useStoredState(ALL_MAILBOXES_HIDDEN_STORAGE_KEY, NO_HIDDEN_MAILBOXES);
	const allMailboxes = storedAllMailboxes === true && mailboxes.length > 1;
	// The view and its filter are read from storage only after hydration; until then nothing may fetch,
	// so the first list is never one mailbox's or unfiltered when the browser remembered otherwise.
	const hydrated = useSyncExternalStore(subscribeNever, isClient, isServer);

	useEffect(() => {
		let cancelled = false;
		// The account the lists are asked for. The first answer may name it only now, and correct the session key with
		// it, so the key says nothing about whose list this is; an account this tab took since then does.
		const askedAs = tabAccount();
		const isCurrent = () => !cancelled && (askedAs === null || askedAs === tabAccount());
		const cancel = () => {
			cancelled = true;
		};
		window.addEventListener(AUTH_SESSION_CHANGED_EVENT, cancel);

		function show(items: MailboxOption[]) {
			if (!isCurrent()) return;
			setMailboxes(items);
			setSemanticSearchAvailable(getCachedSemanticSearchAvailable());
			publishStartupStats({ mailboxes: items.length });

			// The server's list after the local copy's: a chosen mailbox that is gone gives way, even to none.
			const shown = mailboxToShow(items, localStorage.getItem(SELECTED_MAILBOX_STORAGE_KEY));
			setSelectedMailboxState(shown);
			if (shown) localStorage.setItem(SELECTED_MAILBOX_STORAGE_KEY, shown.id);
		}
		const loaded = () => {
			if (isCurrent()) setIsLoading(false);
		};
		// A refresh that failed leaves the local copy's mailboxes, and with them the rows of their lists, on screen.
		const ask = (showsLocalCopy = false) =>
			loadWithRetries(() => fetchMailboxOptions(), isCurrent)
				.then((items) => {
					if (!showsLocalCopy || !isFailedMailboxList(items)) show(items);
				})
				.catch(() => {})
				.finally(loaded);

		// With mail kept in this browser, the list of the last visit is shown first; the server's then replaces it.
		const local = localMailboxOptions();
		if (local) {
			void local.then((items) => {
				if (items) {
					show(items);
					loaded();
				}
				return ask(items !== null);
			});
		} else {
			void ask();
		}

		return () => {
			cancel();
			window.removeEventListener(AUTH_SESSION_CHANGED_EVENT, cancel);
		};
	}, []);

	useEffect(() => {
		function resetMailboxState() {
			setMailboxes([]);
			setSelectedMailboxState(null);
			setIsLoading(true);
		}

		window.addEventListener(AUTH_SESSION_CHANGED_EVENT, resetMailboxState);
		return () => window.removeEventListener(AUTH_SESSION_CHANGED_EVENT, resetMailboxState);
	}, []);

	useEffect(() => {
		function updatePersonalMailboxNames(event: Event) {
			const { name } = (event as CustomEvent<ProfileNameChangedDetail>).detail;
			clearMailboxesCache();
			// Only the primary mailbox follows the profile name; the rest keep their own.
			setMailboxes((items) =>
				items.map((mailbox) => (isIdentityMailbox(mailbox) ? { ...mailbox, displayName: name } : mailbox)),
			);
			setSelectedMailboxState((mailbox) =>
				mailbox && isIdentityMailbox(mailbox) ? { ...mailbox, displayName: name } : mailbox,
			);
		}

		window.addEventListener(PROFILE_NAME_CHANGED_EVENT, updatePersonalMailboxNames);
		return () => window.removeEventListener(PROFILE_NAME_CHANGED_EVENT, updatePersonalMailboxNames);
	}, []);

	useEffect(() => {
		// Reloads the list in place, keeping the chosen mailbox (now with its fresh From addresses) while it is still there.
		function reloadMailboxes() {
			clearMailboxesCache();
			const sessionToken = getClientSessionKey();
			fetchMailboxOptions()
				.then((items) => {
					// A request that failed says nothing about the mailboxes there are.
					if (sessionToken !== getClientSessionKey() || isFailedMailboxList(items)) return;
					setMailboxes(items);
					setSemanticSearchAvailable(getCachedSemanticSearchAvailable());
					setSelectedMailboxState((current) => mailboxToShow(items, current?.id));
				})
				.catch(() => {});
		}

		window.addEventListener(MAILBOXES_CHANGED_EVENT, reloadMailboxes);
		return () => window.removeEventListener(MAILBOXES_CHANGED_EVENT, reloadMailboxes);
	}, []);

	useEffect(() => {
		function updatePersonalMailboxAvatars() {
			clearMailboxesCache();
			setMailboxes((items) =>
				items.map((mailbox) => (isIdentityMailbox(mailbox) ? { ...mailbox, hasAvatar: true } : mailbox)),
			);
			setSelectedMailboxState((mailbox) =>
				mailbox && isIdentityMailbox(mailbox) ? { ...mailbox, hasAvatar: true } : mailbox,
			);
		}

		window.addEventListener(PROFILE_AVATAR_CHANGED_EVENT, updatePersonalMailboxAvatars);
		return () => window.removeEventListener(PROFILE_AVATAR_CHANGED_EVENT, updatePersonalMailboxAvatars);
	}, []);

	const setSelectedMailbox = useCallback((mb: MailboxOption | null) => {
		setSelectedMailboxState(mb);
		if (mb) {
			setMailboxes((items) => items.map((item) => (item.id === mb.id && item !== mb ? mb : item)));
			localStorage.setItem(SELECTED_MAILBOX_STORAGE_KEY, mb.id);
		} else {
			localStorage.removeItem(SELECTED_MAILBOX_STORAGE_KEY);
		}
	}, []);

	const view = useMemo(() => {
		if (!allMailboxes) {
			return { viewMailboxes: selectedMailbox ? [selectedMailbox] : [], mailboxScope: selectedMailbox?.id ?? null };
		}
		const ids = mailboxes.map((mailbox) => mailbox.id);
		const visible = visibleMailboxIds(ids, Array.isArray(hiddenMailboxIds) ? hiddenMailboxIds : []);
		const visibleSet = new Set(visible);
		return {
			viewMailboxes: mailboxes.filter((mailbox) => visibleSet.has(mailbox.id)),
			mailboxScope: mailboxIdsParam(ids, visible),
		};
	}, [allMailboxes, hiddenMailboxIds, mailboxes, selectedMailbox]);

	const value = useMemo(
		() => ({
			selectedMailbox,
			setSelectedMailbox,
			mailboxes,
			isLoading: isLoading || !hydrated,
			allMailboxes,
			setAllMailboxes,
			hiddenMailboxIds,
			setHiddenMailboxIds,
			semanticSearchAvailable,
			...view,
		}),
		[
			allMailboxes,
			hiddenMailboxIds,
			hydrated,
			isLoading,
			mailboxes,
			selectedMailbox,
			semanticSearchAvailable,
			setAllMailboxes,
			setHiddenMailboxIds,
			setSelectedMailbox,
			view,
		],
	);

	return <MailboxContext.Provider value={value}>{children}</MailboxContext.Provider>;
}
