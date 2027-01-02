import { authFetch, getClientSessionKey } from "@/lib/auth/client";
import { patchKeptMessages } from "@/lib/local-copy/local-copy";
import type { Message, ThreadMessage } from "@/hooks/types";
import type { CachedMessageDetail } from "./detail-cache-types";
import { CONVERSATION_CACHE_LIMIT, MESSAGE_DETAIL_CACHE_LIMIT, readRecent, rememberRecent } from "./detail-cache-utils";

const detailCache = new Map<string, CachedMessageDetail>();
const detailRequests = new Map<string, Promise<CachedMessageDetail>>();
const conversationCache = new Map<string, ThreadMessage[]>();

/**
 * Read states this tab changed lately. Opening a message starts its request with the click that marks it read, so
 * the answer can still say unread; the change made here wins over an answer that may predate it.
 */
const localReads = new Map<string, { read: boolean; at: number }>();
const LOCAL_READ_MS = 60_000;

function remember(messageId: string, detail: CachedMessageDetail): void {
	rememberRecent(detailCache, messageId, detail, MESSAGE_DETAIL_CACHE_LIMIT);
}

export function clearMessageDetailCache() {
	detailCache.clear();
	detailRequests.clear();
	conversationCache.clear();
	localReads.clear();
}

export function getCachedMessageDetail(messageId: string): CachedMessageDetail | undefined {
	return readRecent(detailCache, messageId);
}

function noteLocalRead(messageId: string, read: boolean): void {
	const now = Date.now();
	for (const [id, entry] of localReads) if (now - entry.at >= LOCAL_READ_MS) localReads.delete(id);
	localReads.set(messageId, { read, at: now });
}

/** The detail with a read state this tab changed in the last minute applied over the server's. */
export function withLocalRead<T extends CachedMessageDetail>(messageId: string, detail: T): T {
	const local = localReads.get(messageId);
	if (!local || Date.now() - local.at >= LOCAL_READ_MS || !detail.message || detail.message.read === local.read)
		return detail;
	return { ...detail, message: { ...detail.message, read: local.read } };
}

function setCachedRead(messageId: string, read: boolean): void {
	const cached = detailCache.get(messageId);
	if (cached?.message) detailCache.set(messageId, { ...cached, message: { ...cached.message, read } });
}

export function setCachedMessageRead(messageId: string, read: boolean): void {
	noteLocalRead(messageId, read);
	setCachedRead(messageId, read);
	patchKeptMessages([messageId], { read });
}

/** A read change this tab made did not land: the cached detail is unread again and the server's answer counts. */
export function revertCachedMessageRead(messageId: string): void {
	localReads.delete(messageId);
	setCachedRead(messageId, false);
	patchKeptMessages([messageId], { read: false });
}

/** A message was snoozed or woken (`null`): a later open from the cache must say the same. */
export function setCachedMessageSnooze(messageId: string, snoozedUntil: string | null): void {
	patchKeptMessages([messageId], { snoozedUntil });
	const cached = detailCache.get(messageId);
	if (cached?.message) detailCache.set(messageId, { ...cached, message: { ...cached.message, snoozedUntil } });
}

/**
 * Keeps a detail the reader got from elsewhere (the thread response), for the assistant and the next open, unless
 * the account changed since `sessionKey` asked for it: a switch clears the cache, and an answer that comes in later
 * belongs to the account that asked.
 */
export function rememberMessageDetail(messageId: string, detail: CachedMessageDetail, sessionKey: string | null): void {
	if (getClientSessionKey() === sessionKey) remember(messageId, detail);
}

/** The conversation the reader last listed around a message, so opening it again draws it whole at once. */
export function getCachedConversation(messageId: string): ThreadMessage[] | undefined {
	return readRecent(conversationCache, messageId);
}

/** Like `rememberMessageDetail`: kept only for the account that asked. */
export function rememberConversation(messageId: string, messages: ThreadMessage[], sessionKey: string | null): void {
	if (getClientSessionKey() === sessionKey)
		rememberRecent(conversationCache, messageId, messages, CONVERSATION_CACHE_LIMIT);
}

export function primeMessageDetail(message: Message): void {
	if (message.textBody === undefined && message.htmlBody === undefined) return;
	remember(message.id, {
		message,
		body: { textBody: message.textBody ?? null, htmlBody: message.htmlBody ?? null },
	});
}

export async function fetchCachedMessageDetail(messageId: string, force = false): Promise<CachedMessageDetail> {
	if (!force && detailCache.has(messageId)) return readRecent(detailCache, messageId) ?? {};
	// Shared and cached only within the account that asked (see rememberMessageDetail).
	const sessionKey = getClientSessionKey();
	const key = `${sessionKey}:${messageId}`;
	if (!force && detailRequests.has(key)) return detailRequests.get(key) ?? {};
	const request = authFetch(`/api/messages/${messageId}`)
		.then((response) => response.json() as Promise<CachedMessageDetail>)
		.then((data) => {
			rememberMessageDetail(messageId, data, sessionKey);
			return data;
		})
		.finally(() => detailRequests.delete(key));
	detailRequests.set(key, request);
	return request;
}
