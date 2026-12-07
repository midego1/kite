import { authFetch } from "@/lib/auth/client";
import { D1_PRIMARY_READ_HEADER } from "@/lib/d1-session-utils";
import { parseSearchQuery } from "@/lib/search/query-utils";
import { getUserTimeZone } from "@/lib/time/utils";
import { setCachedMessageRead } from "@/lib/messages/detail-cache";
import { SENT_FOLDER_STATUS_PARAM } from "@/lib/messages/send-state-utils";
import { withReadState } from "@/lib/messages/thread-unread-utils";
import type { MessageFilterOptions, MessageFolder } from "./types";
import type { MessageCounts, MessageListResponse } from "./types";

/**
 * The search string goes to the server whole; operators are parsed there
 * against the full-text index. Only the read state is lifted out here so the
 * unread toggle and `is:unread` share one `read` parameter.
 */
export function parseMessageSearchQuery(query: string): MessageFilterOptions {
	const parsed = parseSearchQuery(query);
	const filters: MessageFilterOptions = {};
	if (parsed.read) filters.read = parsed.read;
	const remaining = query
		.replace(/(^|\s)(is:(un)?read|:(un)?read)(?=\s|$)/gi, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (remaining) filters.query = remaining;
	return filters;
}

const FOLDER_QUERY: Partial<Record<MessageFolder, { direction?: "inbound" | "outbound"; status: string }>> = {
	inbox: { direction: "inbound", status: "received" },
	screener: { direction: "inbound", status: "screening" },
	sent: { direction: "outbound", status: SENT_FOLDER_STATUS_PARAM },
	drafts: { direction: "outbound", status: "draft" },
	archived: { status: "archived" },
	trash: { status: "trash" },
	spam: { status: "spam" },
};

/**
 * A mailbox scope is one mailbox id, several ids joined by commas (the All mailboxes view
 * narrowed by its filter), or null for every mailbox the user can open. A string keeps it a
 * stable cache key and effect dependency.
 */
export function setMailboxScopeParam(params: URLSearchParams, scope: string | null | undefined) {
	if (!scope) return;
	params.set(scope.includes(",") ? "mailboxIds" : "mailboxId", scope);
}

export function getMessageQueryParams(
	folder: MessageFolder,
	mailboxId?: string | null,
	filters?: MessageFilterOptions,
	folderId?: string | null,
) {
	const params = new URLSearchParams();
	params.set("timeZone", getUserTimeZone());

	const folderQuery = FOLDER_QUERY[folder];
	if (folderQuery?.direction) params.set("direction", folderQuery.direction);
	if (folderQuery) params.set("status", folderQuery.status);
	if (folder === "starred") params.set("starred", "true");
	if (folder === "snoozed") params.set("snoozed", "true");

	if (folderId) params.set("folderId", folderId);
	setMailboxScopeParam(params, mailboxId);
	const searchFilters = filters?.query ? parseMessageSearchQuery(filters.query) : null;
	const parsedFilters = searchFilters
		? { ...filters, ...searchFilters, read: filters?.read ?? searchFilters.read }
		: filters;
	if (parsedFilters?.query?.trim()) params.set("q", parsedFilters.query.trim());
	if (parsedFilters?.title?.trim()) params.set("title", parsedFilters.title.trim());
	if (parsedFilters?.read && parsedFilters.read !== "all") params.set("read", parsedFilters.read);
	if (filters?.limit) params.set("limit", String(filters.limit));
	if (filters?.offset) params.set("offset", String(filters.offset));
	if (filters?.cursor) params.set("cursor", filters.cursor);
	if (filters?.group) params.set("group", filters.group);
	if (filters?.semantic === false) params.set("semantic", "0");

	return params;
}

const messageCountsCache = new Map<string, MessageCounts>();
const messageCountsRequests = new Map<string, Promise<MessageCounts | undefined>>();
const messageListCache = new Map<string, MessageListResponse>();
const messageListFetchedAt = new WeakMap<MessageListResponse, number>();
const messageListRequests = new Map<string, Promise<MessageListResponse>>();
let messageCacheGeneration = 0;
let messageCountsGeneration = 0;

export function clearMessageCountsCache() {
	messageCountsGeneration += 1;
	messageCountsCache.clear();
	messageCountsRequests.clear();
}

export function clearMessageListCache() {
	messageCacheGeneration += 1;
	messageListCache.clear();
	messageListRequests.clear();
}

/**
 * Mirror a read/unread change into the cached lists and details, so a list
 * remounted later (or a detail reopened) never shows the old state.
 */
export function markMessagesReadInCaches(messageIds: string[], read: boolean) {
	const ids = new Set(messageIds);
	for (const [key, response] of messageListCache) {
		if (!response.messages?.some((message) => ids.has(message.id))) continue;
		const next = {
			...response,
			messages: response.messages.map((message) => {
				if (!ids.has(message.id)) return message;
				return withReadState(message, read);
			}),
		};
		// The rewritten copy is still as fresh as the response it came from.
		const fetchedAt = messageListFetchedAt.get(response);
		if (fetchedAt) messageListFetchedAt.set(next, fetchedAt);
		messageListCache.set(key, next);
	}
	for (const id of ids) setCachedMessageRead(id, read);
}

// Caches must drop on every change, including ones made while no list is mounted
// (e.g. reading a message from the popup on a page without the inbox list).
if (typeof window !== "undefined") {
	window.addEventListener("kite:messages-changed", (event) => {
		clearMessageListCache();
		clearMessageCountsCache();
		if ((event as CustomEvent<{ realtime?: boolean }>).detail?.realtime)
			primaryReadsUntil = Date.now() + PRIMARY_READ_MS;
	});
}

/**
 * How long list and count refetches read the database primary after a realtime notice. The change it announces (new
 * mail, a queue job) was written outside this browser's D1 session, so its bookmark does not cover it and a read
 * replica could still be behind (docs/operations.md#d1-read-replication).
 */
const PRIMARY_READ_MS = 5_000;
let primaryReadsUntil = 0;

function freshReadHeaders(): Record<string, string> | undefined {
	return Date.now() < primaryReadsUntil ? { [D1_PRIMARY_READ_HEADER]: "1" } : undefined;
}

export function clearMessageClientState() {
	messageCacheGeneration += 1;
	messageCountsGeneration += 1;
	messageCountsCache.clear();
	messageCountsRequests.clear();
	messageListCache.clear();
	messageListRequests.clear();
}

export async function fetchMessageCounts(mailboxId?: string | null, force = false): Promise<MessageCounts | undefined> {
	const key = mailboxId ?? "all";
	if (!force && messageCountsCache.has(key)) return messageCountsCache.get(key);
	if (!force && messageCountsRequests.has(key)) return messageCountsRequests.get(key);

	const requestGeneration = messageCacheGeneration;
	const countsGeneration = messageCountsGeneration;
	const request = (async () => {
		const params = new URLSearchParams();
		setMailboxScopeParam(params, mailboxId);
		const query = params.toString();
		const res = await authFetch(`/api/messages/counts${query ? `?${query}` : ""}`, {
			headers: freshReadHeaders(),
		});
		const data = (await res.json()) as { counts?: MessageCounts };
		const counts = data.counts;
		if (counts && requestGeneration === messageCacheGeneration && countsGeneration === messageCountsGeneration) {
			messageCountsCache.set(key, counts);
		}
		return counts;
	})().finally(() => {
		if (messageCountsRequests.get(key) === request) {
			messageCountsRequests.delete(key);
		}
	});

	messageCountsRequests.set(key, request);
	return request;
}

/** When a list response came from the server, in milliseconds; null for one this tab did not fetch. */
export function getMessageListFetchedAt(response: MessageListResponse): number | null {
	return messageListFetchedAt.get(response) ?? null;
}

export function getCachedMessageList(params: URLSearchParams): MessageListResponse | undefined {
	return messageListCache.get(params.toString());
}

export async function fetchMessageList(params: URLSearchParams, force = false): Promise<MessageListResponse> {
	const key = params.toString();
	if (!force && messageListCache.has(key)) return messageListCache.get(key) ?? {};
	if (!force && messageListRequests.has(key)) return messageListRequests.get(key) ?? {};

	const requestGeneration = messageCacheGeneration;
	const request = authFetch(`/api/messages?${key}`, { headers: freshReadHeaders() })
		.then((res) => res.json())
		.then((data) => {
			const response = data as MessageListResponse;
			messageListFetchedAt.set(response, Date.now());
			if (requestGeneration === messageCacheGeneration) {
				messageListCache.set(key, response);
			}
			return response;
		})
		.finally(() => {
			if (requestGeneration === messageCacheGeneration) {
				messageListRequests.delete(key);
			}
		});

	messageListRequests.set(key, request);
	return request;
}
