import { AUTH_SESSION_CHANGED_EVENT, authFetch, getClientSessionKey } from "@/lib/auth/client";
import {
	getCachedConversation,
	getCachedMessageDetail,
	rememberConversation,
	rememberMessageDetail,
} from "@/lib/messages/detail-cache";
import {
	answerCopyUser,
	forgetConversations,
	keepConversation,
	localCopyUser,
	readKeptConversation,
} from "@/lib/local-copy/local-copy";
import { isMarkedNoStore, keptConversation, noLongerSettled } from "./reader-thread-copy-utils";
import type { ReaderThreadResponse } from "./reader-thread-types";
import { conversationOf, detailFromThread } from "./reader-thread-utils";

type ReaderThreadResult = {
	ok: boolean;
	/** The server says that there is no such message for this user: gone, or no longer theirs to read. */
	refused: boolean;
	data: ReaderThreadResponse & { error?: string };
	/** Keeps the answer in the local copy, when there is one and the answer may be kept. */
	keep: () => void;
};

const isRefusal = (status: number) => status === 403 || status === 404 || status === 410;

/** How long a request started by the click waits for the reader that asked for it. */
const WARM_FOR_MS = 10_000;

const requests = new Map<string, Promise<ReaderThreadResult>>();
const warmed = new Map<string, { at: number; request: Promise<ReaderThreadResult> }>();

/** Requests are shared within the session that started them: an account switch never reuses another's answer. */
const requestKey = (messageId: string) => `${getClientSessionKey()}:${messageId}`;

function load(messageId: string): Promise<ReaderThreadResult> {
	const askedFor = localCopyUser();
	const askedAt = Date.now();
	return authFetch(`/api/messages/${encodeURIComponent(messageId)}/thread?detail=1`).then(async (response) => {
		const copyUser = answerCopyUser(askedFor, response);
		const storable = response.ok && !isMarkedNoStore(response.headers.get("Cache-Control"));
		const data = (await response.json()) as ReaderThreadResult["data"];
		const refused = isRefusal(response.status);
		if (refused) forgetConversations([messageId]);
		const keep = () => {
			if (copyUser === null) return;
			const kept = storable ? keptConversation(messageId, data) : null;
			if (kept) keepConversation(messageId, kept, copyUser, askedAt);
			// Nor may the same conversation stay under another of its messages.
			else forgetConversations([messageId, ...(data.messages ?? []).map(({ id }) => id)]);
		};
		return { ok: response.ok, refused, data, keep };
	});
}

/** The conversation asked for again while its message is open: the reader has the rest. */
export async function refetchConversation(messageId: string): Promise<Pick<ReaderThreadResult, "ok" | "data">> {
	const response = await authFetch(`/api/messages/${messageId}/thread`);
	if (isRefusal(response.status)) forgetConversations([messageId]);
	const data = (await response.json()) as ReaderThreadResult["data"];
	// A message that left the conversation, to Spam or for good, takes the kept copies holding it along.
	if (response.ok) forgetConversations(noLongerSettled(getCachedConversation(messageId) ?? [], data));
	return { ok: response.ok, data };
}

const keptReads = new Map<string, Promise<ReaderThreadResponse | null>>();

/**
 * The message's conversation from the local copy, for the reader to show while it asks the server; null when no copy
 * can hold it. The reader and its conversation hook ask in the same render and share one read. Never put in the
 * tab's own caches: only the server's answer goes there.
 */
export function keptReaderThread(messageId: string): Promise<ReaderThreadResponse | null> | null {
	const key = requestKey(messageId);
	const pending = keptReads.get(key);
	if (pending) return pending;
	const read = readKeptConversation(messageId) as Promise<ReaderThreadResponse | null> | null;
	if (!read) return null;
	const settled = read.catch(() => null).finally(() => keptReads.delete(key));
	keptReads.set(key, settled);
	return settled;
}

/**
 * Starts the reader's request as the message is clicked, so it runs while the reader renders. The reader takes it
 * over once (a later open asks again, so it never shows an older answer).
 */
export function warmReaderThread(messageId: string): void {
	const key = requestKey(messageId);
	if (requests.has(key)) return;
	forgetOldWarmed();
	// Already asked for moments ago, as a neighbour of the message that was open: that request is the reader's.
	if (warmed.has(key)) return;
	const request = load(messageId);
	request.catch(() => undefined);
	warmed.set(key, { at: Date.now(), request });
}

function forgetOldWarmed(): void {
	const now = Date.now();
	for (const [id, entry] of warmed) if (now - entry.at >= WARM_FOR_MS) warmed.delete(id);
}

/**
 * Fetches a message next to the open one ahead (Older and Newer, once the reader knows them), so stepping to it
 * draws it from the cache instead of waiting for the server. The answer is kept as `warmed`: the reader shows it at
 * once and still takes its own answer over it. A reader that opens the message within `WARM_FOR_MS` takes this very
 * request over, so stepping quickly asks once. Nothing is asked for a message already held, and a change to the mail
 * drops the request (not what it cached), so the reader never takes an answer from before the change as its own.
 */
export function warmNeighbourThread(messageId: string): void {
	const key = requestKey(messageId);
	forgetOldWarmed();
	if (requests.has(key) || warmed.has(key)) return;
	if (getCachedMessageDetail(messageId)?.body) return;
	const sessionKey = getClientSessionKey();
	const request = load(messageId);
	// A request that failed is not handed to the reader, which asks itself.
	const drop = () => {
		if (warmed.get(key)?.request === request) warmed.delete(key);
	};
	warmed.set(key, { at: Date.now(), request });
	request
		.then(({ ok, data }) => {
			if (!ok) return drop();
			const detail = detailFromThread(messageId, data);
			// A reader that opened the message meanwhile has stored its own answer, which is not replaced.
			if (!detail || getCachedMessageDetail(messageId)?.body) return;
			rememberMessageDetail(messageId, { ...detail, warmed: true }, sessionKey);
			rememberConversation(messageId, conversationOf(data), sessionKey);
		})
		.catch(drop);
}

// A request made ahead is from before a change to the mail, so the reader must not take it over as its own answer.
// What it put in the cache stays (marked `warmed`): the message still shows at once and the reader asks anew. A
// read is no such change: it alters no conversation's content, every opened unread message causes one right after
// its neighbours were asked for, and a read of the message itself is applied over the answer (`withLocalRead`).
// An account change forgets them all. Listened for here, so only pages with the reader load this.
if (typeof window !== "undefined") {
	window.addEventListener("kite:messages-changed", (event) => {
		const readIds = (event as CustomEvent<{ readIds?: string[] } | null>).detail?.readIds;
		if (!readIds?.length) warmed.clear();
	});
	window.addEventListener(AUTH_SESSION_CHANGED_EVENT, () => {
		warmed.clear();
		// Those on their way are never answered (authFetch), so nobody may join them when this account comes back.
		requests.clear();
	});
}

/**
 * The reader's one request when a message opens (`/thread?detail=1`): the message, its conversation and the rest of
 * what the reader shows. The reader's loader and its conversation hook ask for it in the same render, so callers
 * share the request in flight.
 */
export function fetchReaderThread(messageId: string): Promise<ReaderThreadResult> {
	const key = requestKey(messageId);
	const pending = requests.get(key);
	if (pending) return pending;
	const warm = warmed.get(key);
	warmed.delete(key);
	const request = warm && Date.now() - warm.at < WARM_FOR_MS ? warm.request : load(messageId);
	requests.set(key, request);
	const done = () => {
		if (requests.get(key) === request) requests.delete(key);
	};
	request.then(done, done);
	// Only what is opened is kept, not what was fetched ahead and never looked at.
	request.then(({ keep }) => keep()).catch(() => undefined);
	return request;
}
