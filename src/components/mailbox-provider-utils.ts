import { authFetch, getClientSessionKey } from "@/lib/auth/client";
import type { MailboxOption } from "./mailbox-provider";
import { isPassingFailure, markPassingFailure } from "@/hooks/retry-utils";
import { clearStoredState } from "@/hooks/use-stored-state";
import { MAILING_LIST_NOTICE_STORAGE_KEY } from "@/components/messages/mailing-list-notice-utils";
import { answerCopyUser, localCopyUser, saveLocalAnswer, takeLocalAnswer } from "@/lib/local-copy/local-copy";
import { START_MAILBOXES_URL } from "@/lib/start/start-request-utils";

let mailboxesCache: MailboxOption[] | null = null;
let mailboxesCacheSessionToken: string | null = null;
let mailboxesRequest: Promise<MailboxOption[]> | null = null;
let mailboxesRequestSessionToken: string | null = null;
let cacheGeneration = 0;
// Piggybacks on the same /api/mailboxes response fetchMailboxOptions already makes, rather than a request of its
// own: whether the By meaning search chip has anything to do (install switch and assistant kill switch). Shown
// optimistically (true) until the first response names it off, matching the chip's own "on by default" starting state.
let semanticSearchAvailableCache = true;

export function getCachedSemanticSearchAvailable(): boolean {
	return semanticSearchAvailableCache;
}
export const SELECTED_MAILBOX_STORAGE_KEY = "selected-mailbox-id";
/** Browser preferences of the All mailboxes view (see appearance-preferences.ts): on, the hidden mailboxes, the last From. */
export const ALL_MAILBOXES_STORAGE_KEY = "kite-all-mailboxes";
export const ALL_MAILBOXES_HIDDEN_STORAGE_KEY = "kite-all-mailboxes-hidden";
export const LAST_FROM_STORAGE_KEY = "kite-compose-last-from";

/**
 * The primary mailbox is the one at the account address; it is the only mailbox
 * whose name and avatar follow the profile.
 */
export function isIdentityMailbox(mailbox: Pick<MailboxOption, "type" | "isPrimary">): boolean {
	return mailbox.type === "personal" && !!mailbox.isPrimary;
}

/** The mailbox chosen before while `mailboxes` still has it, else the one a first visit starts with. */
export function mailboxToShow(mailboxes: MailboxOption[], chosenId: string | null | undefined): MailboxOption | null {
	return (
		mailboxes.find((mailbox) => mailbox.id === chosenId) ??
		mailboxes.find((mailbox) => mailbox.isPrimary) ??
		mailboxes[0] ??
		null
	);
}

/** Fired after something the mailbox list carries changed elsewhere (a connected account's From addresses). */
export const MAILBOXES_CHANGED_EVENT = "kite:mailboxes-changed";

export function clearMailboxesCache() {
	cacheGeneration += 1;
	mailboxesCache = null;
	mailboxesCacheSessionToken = null;
	mailboxesRequest = null;
	mailboxesRequestSessionToken = null;
}

export function clearMailboxClientState() {
	clearMailboxesCache();
	if (typeof window !== "undefined") {
		localStorage.removeItem(SELECTED_MAILBOX_STORAGE_KEY);
		// The All mailboxes view, its filter, the last From and hidden list notices belong to the account that signed out.
		clearStoredState([
			ALL_MAILBOXES_STORAGE_KEY,
			ALL_MAILBOXES_HIDDEN_STORAGE_KEY,
			LAST_FROM_STORAGE_KEY,
			MAILING_LIST_NOTICE_STORAGE_KEY,
		]);
	}
}

/**
 * How many mailboxes the list this tab already has holds, 0 without one: a page that mounts again (from Settings to the
 * Inbox) can keep the room of what depends on it while the provider hands the list out.
 */
export function cachedMailboxCount(): number {
	return mailboxesCache && mailboxesCacheSessionToken === getClientSessionKey() ? mailboxesCache.length : 0;
}

type MailboxesAnswer = { mailboxes?: MailboxOption[]; semanticSearchAvailable?: boolean };

/** The fields of `/api/mailboxes` the app keeps of each mailbox. */
function toMailboxOptions(data: MailboxesAnswer): MailboxOption[] {
	return (Array.isArray(data.mailboxes) ? data.mailboxes : []).map((m) => ({
		id: m.id,
		domainId: m.domainId,
		localPart: m.localPart,
		hostname: m.hostname,
		displayName: m.displayName,
		signature: m.signature,
		autoReplyEnabled: m.autoReplyEnabled,
		autoReplySubject: m.autoReplySubject,
		autoReplyBody: m.autoReplyBody,
		hasAvatar: m.hasAvatar,
		type: m.type,
		permission: m.permission,
		isPrimary: m.isPrimary,
		senderAddresses: m.senderAddresses,
		switchedOffAddresses: m.switchedOffAddresses,
		externalIdentities: m.externalIdentities,
		screener: m.screener,
		aiDisabled: m.aiDisabled === true,
	}));
}

/**
 * The mailbox list as the local copy holds it (local-copy.ts), for a page that starts from the copy; a plain null
 * without one. The caller shows it and then asks the server with `fetchMailboxOptions`, whose answer replaces it.
 */
export function localMailboxOptions(): Promise<MailboxOption[] | null> | null {
	const local = takeLocalAnswer<MailboxesAnswer>(START_MAILBOXES_URL);
	if (!local) return null;
	return local.then((data) => {
		if (!data || !Array.isArray(data.mailboxes)) return null;
		semanticSearchAvailableCache = data.semanticSearchAvailable !== false;
		return toMailboxOptions(data);
	});
}

/** Mailbox lists that stand for a request the server did not answer with one (an error), not for "no mailboxes". */
const failedMailboxLists = new WeakSet<MailboxOption[]>();

/** Whether `items` stands for a failed request: a page that already shows the local copy's mailboxes keeps them. */
export function isFailedMailboxList(items: MailboxOption[]): boolean {
	return failedMailboxLists.has(items);
}

export async function fetchMailboxOptions(force = false): Promise<MailboxOption[]> {
	const sessionToken = getClientSessionKey();
	if (!force && mailboxesCache && mailboxesCacheSessionToken === sessionToken) return mailboxesCache;
	if (!force && mailboxesRequest && mailboxesRequestSessionToken === sessionToken) return mailboxesRequest;

	const requestGeneration = cacheGeneration;
	mailboxesRequestSessionToken = sessionToken;
	// Another tab may switch the account before the answer arrives, or have done so without this browser knowing:
	// it is kept only for who asked, when the server names them.
	const askedFor = localCopyUser();
	mailboxesRequest = authFetch(START_MAILBOXES_URL)
		.then(async (res) => ({
			ok: res.ok,
			passing: isPassingFailure(res.status),
			copyUser: answerCopyUser(askedFor, res),
			data: (await res.json()) as MailboxesAnswer,
		}))
		.then(({ ok, passing, copyUser, data }) => {
			semanticSearchAvailableCache = data.semanticSearchAvailable !== false;
			const items = toMailboxOptions(data);
			if (!ok) failedMailboxLists.add(items);
			// Never kept as "no mailboxes": the provider asks again.
			if (passing) return markPassingFailure(items);
			if (requestGeneration === cacheGeneration) {
				mailboxesCache = items;
				mailboxesCacheSessionToken = sessionToken;
				// Only the fields above are kept in the browser, with the mail (when that setting is on), and only a
				// real answer for the session that asked: a failed request is never kept as "no mailboxes".
				if (ok && Array.isArray(data.mailboxes) && sessionToken === getClientSessionKey()) {
					saveLocalAnswer(
						START_MAILBOXES_URL,
						{ mailboxes: items, semanticSearchAvailable: semanticSearchAvailableCache } satisfies MailboxesAnswer,
						copyUser,
					);
				}
			}
			return items;
		})
		.finally(() => {
			if (requestGeneration === cacheGeneration) {
				mailboxesRequest = null;
				mailboxesRequestSessionToken = null;
			}
		});

	return mailboxesRequest;
}
