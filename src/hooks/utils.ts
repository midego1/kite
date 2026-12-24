import { authFetch } from "@/lib/auth/client";
import { D1_PRIMARY_READ_HEADER } from "@/lib/d1-session-utils";
import { parseSearchQuery } from "@/lib/search/query-utils";
import { getUserTimeZone } from "@/lib/time/utils";
import { setCachedMessageRead } from "@/lib/messages/detail-cache";
import { SENT_FOLDER_STATUS_PARAM } from "@/lib/messages/send-state-utils";
import { withReadState } from "@/lib/messages/thread-unread-utils";
import type { MessageFilterOptions, MessageFolder } from "./types";
import type { MessageCounts, MessageCountsDelta, MessageListResponse } from "./types";
import { countsChangeNumber, countsChangesLanded, forgetCountsChanges } from "./counts-changes";
import { isPassingFailure, markPassingFailure } from "./retry-utils";
import { applyMessageCountsDelta, countsDeltaInScope } from "@/lib/mailboxes/mailbox-counts-utils";
import {
	answerCopyUser,
	dropLocalAnswers,
	forgetPutAside,
	localCopyUser,
	rewriteLocalAnswers,
	saveLocalAnswer,
	takeLocalAnswer,
} from "@/lib/local-copy/local-copy";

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
/** Goes up when the tab changes account. */
let accountNumber = 0;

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
		const copyUser = listCopyUsers.get(response) ?? null;
		listCopyUsers.set(next, copyUser);
		saveLocalAnswer(`${LIST_URL}?${key}`, next, copyUser);
	}
	for (const id of ids) setCachedMessageRead(id, read);
}

// Caches must drop on every change, including ones made while no list is mounted
// (e.g. reading a message from the popup on a page without the inbox list).
if (typeof window !== "undefined") {
	window.addEventListener("kite:messages-changed", (event) => {
		clearMessageListCache();
		clearMessageCountsCache();
		// The local copy keeps no list or count from before a change; the lists on screen are fetched and kept again.
		dropLocalAnswers(["list", "counts"]);
		if ((event as CustomEvent<{ realtime?: boolean }>).detail?.realtime)
			primaryReadsUntil = Date.now() + PRIMARY_READ_MS;
	});
	window.addEventListener("kite:message-counts-changed", () => dropLocalAnswers(["counts"]));
	// A read or unread moves the counts on screen at once. What is kept for the next view moves with them, or a view
	// opened later would start from the number before.
	window.addEventListener("kite:message-counts-delta", (event) => {
		const delta = (event as CustomEvent<MessageCountsDelta>).detail;
		if (!delta) return;
		for (const [key, counts] of messageCountsCache)
			messageCountsCache.set(key, applyMessageCountsDelta(counts, countsDeltaInScope(delta, countsScope(key))));
		rewriteLocalAnswers(
			"counts",
			(body, url) => {
				const counts = (body as { counts?: MessageCounts } | null)?.counts;
				if (!counts) return body;
				const params = new URLSearchParams(url.split("?")[1]);
				const scope = params.get("mailboxId") ?? params.get("mailboxIds");
				return { counts: applyMessageCountsDelta(counts, countsDeltaInScope(delta, scope)) };
			},
			countsCopyUser,
		);
	});
}

const LIST_URL = "/api/messages";
const COUNTS_URL = "/api/messages/counts";
/**
 * The user each cached list was asked for and answered for, as far as the local copy goes (`answerCopyUser`): a read
 * mark made in a cached list is mirrored into the copy as theirs, so it is left out once another tab switched this
 * browser to another account.
 */
const listCopyUsers = new WeakMap<MessageListResponse, string | null>();
/** The same for the counts, which move together: whoever this tab's counts were last answered for. */
let countsCopyUser: string | null = null;
/** Answers that came from the local copy, not the server: whoever shows one asks the server next. */
const localAnswers = new WeakSet<object>();
/** Answers that refuse a list: 404, for a mailbox that is gone or that the user no longer has access to. */
const refusedLists = new WeakSet<object>();

/** Whether a list or counts answer came from the local copy (local-copy.ts), so the server is still to be asked. */
export function isLocalAnswer(answer: object | undefined): boolean {
	return answer !== undefined && localAnswers.has(answer);
}

/** Whether the server refused this list because its mailbox is not the user's (any more). */
export function isRefusedList(answer: MessageListResponse): boolean {
	return refusedLists.has(answer);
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
	accountNumber += 1;
	forgetCountsChanges();
}

/**
 * The per-mailbox folders (`?breakdown=`) the mounted counts hooks want, per scope, counted per hook. Every request for
 * a scope asks for all of them, so hooks reading the same scope share one request and one answer whatever each needs;
 * hooks register in a layout effect, before any of them fetches.
 */
const countsBreakdowns = new Map<string, Map<MessageFolder, number>>();
const latestCountsRequest = new Map<string, object>();
/** The breakdown the cached answer, and the request in flight, were asked with, as sent. */
const cachedCountsBreakdown = new Map<string, string>();
const requestedCountsBreakdown = new Map<string, string>();

function countsKey(mailboxId?: string | null) {
	return mailboxId ?? "all";
}

function countsScope(key: string): string | null {
	return key === "all" ? null : key;
}

function wantedBreakdown(key: string): string {
	return Array.from(countsBreakdowns.get(key)?.keys() ?? [])
		.sort()
		.join(",");
}

/** Whether an answer asked with `had` carries every folder in `wanted`. */
function coversBreakdown(had: string | undefined, wanted: string): boolean {
	if (!wanted) return true;
	const folders = new Set(had ? had.split(",") : []);
	return wanted.split(",").every((folder) => folders.has(folder));
}

/** Asks for `folder`'s per-mailbox numbers in the counts of this scope until the returned function is called. */
export function wantCountsBreakdown(mailboxId: string | null | undefined, folder: MessageFolder): () => void {
	const key = countsKey(mailboxId);
	const wanted = countsBreakdowns.get(key) ?? new Map<MessageFolder, number>();
	countsBreakdowns.set(key, wanted);
	wanted.set(folder, (wanted.get(folder) ?? 0) + 1);
	return () => {
		const left = (wanted.get(folder) ?? 1) - 1;
		if (left > 0) wanted.set(folder, left);
		else wanted.delete(folder);
		if (wanted.size === 0 && countsBreakdowns.get(key) === wanted) countsBreakdowns.delete(key);
	};
}

/** How often an answer that a read mark crossed is asked for again before it is taken as it is. */
const CROSSED_ANSWERS = 2;

/**
 * The server's counts, with every read mark of this tab in them. A mark on its way is waited for, and an answer that
 * one crossed is asked for again: it may be from before the mark or after it, so moving it by the mark could count
 * twice and leaving it could show the old number. Null once the tab has changed account.
 */
async function askCounts(url: string): Promise<{ res: Response; askedFor: string | null } | null> {
	const account = accountNumber;
	for (let crossed = 0; ; crossed += 1) {
		// Awaited only when there is one, so that a request normally leaves at once.
		const landed = countsChangesLanded();
		if (landed) await landed;
		if (account !== accountNumber) return null;
		const before = countsChangeNumber();
		const generation = messageCountsGeneration;
		const askedFor = localCopyUser();
		const res = await authFetch(url, { headers: freshReadHeaders() });
		// Counts dropped meanwhile (mail changed) are asked for again by whoever shows them.
		if (before === countsChangeNumber() || generation !== messageCountsGeneration || crossed >= CROSSED_ANSWERS)
			return { res, askedFor };
	}
}

export async function fetchMessageCounts(mailboxId?: string | null, force = false): Promise<MessageCounts | undefined> {
	const key = countsKey(mailboxId);
	const breakdown = wantedBreakdown(key);
	if (!force && messageCountsCache.has(key) && coversBreakdown(cachedCountsBreakdown.get(key), breakdown))
		return messageCountsCache.get(key);
	if (!force && messageCountsRequests.has(key) && coversBreakdown(requestedCountsBreakdown.get(key), breakdown))
		return messageCountsRequests.get(key);

	const params = new URLSearchParams();
	setMailboxScopeParam(params, mailboxId);
	if (breakdown) params.set("breakdown", breakdown);
	const query = params.toString();
	const url = `${COUNTS_URL}${query ? `?${query}` : ""}`;
	// The local copy's counts first, when this page starts from it; the caller then asks again and reaches
	// the server. Not after a read mark: the copy's answer was read when the page loaded.
	const local = force || countsChangeNumber() > 0 ? null : takeLocalAnswer<{ counts?: MessageCounts }>(url);
	if (local) {
		const kept = (await local)?.counts;
		if (kept?.folders?.inbox && Array.isArray(kept.mailboxes)) {
			localAnswers.add(kept);
			return kept;
		}
		return fetchMessageCounts(mailboxId, force);
	}

	const requestGeneration = messageCacheGeneration;
	const countsGeneration = messageCountsGeneration;
	// A newer request for the scope (one that asks for more) replaces this one's answer in the cache.
	const sent = {};
	latestCountsRequest.set(key, sent);
	const request = (async () => {
		const answer = await askCounts(url);
		if (!answer) return undefined;
		const { res, askedFor } = answer;
		const copyUser = answerCopyUser(askedFor, res);
		// The caller asks again; without this the counts would stay at nothing until the next change.
		if (isPassingFailure(res.status)) throw new Error(`The counts failed with ${res.status}`);
		const data = (await res.json()) as { counts?: MessageCounts };
		const counts = data.counts;
		if (
			counts &&
			requestGeneration === messageCacheGeneration &&
			countsGeneration === messageCountsGeneration &&
			latestCountsRequest.get(key) === sent
		) {
			messageCountsCache.set(key, counts);
			cachedCountsBreakdown.set(key, breakdown);
			countsCopyUser = copyUser;
			if (res.ok) saveLocalAnswer(url, { counts }, copyUser);
		}
		return counts;
	})().finally(() => {
		if (messageCountsRequests.get(key) === request) {
			messageCountsRequests.delete(key);
		}
	});

	messageCountsRequests.set(key, request);
	requestedCountsBreakdown.set(key, breakdown);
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

	const url = `${LIST_URL}?${key}`;
	// The local copy's list first, when this page starts from it; the caller then asks again and reaches the server.
	const local = force ? null : takeLocalAnswer<MessageListResponse>(url);
	if (local) {
		const kept = await local;
		if (kept && Array.isArray(kept.messages)) {
			localAnswers.add(kept);
			return kept;
		}
		return fetchMessageList(params, force);
	}

	const requestGeneration = messageCacheGeneration;
	const askedFor = localCopyUser();
	const request = authFetch(url, { headers: freshReadHeaders() })
		.then(async (res) => ({
			ok: res.ok,
			passing: isPassingFailure(res.status),
			refused: res.status === 404,
			copyUser: answerCopyUser(askedFor, res),
			data: (await res.json()) as unknown,
		}))
		.then(({ ok, passing, refused, copyUser, data }) => {
			const response = data as MessageListResponse;
			// Not kept: it is no list, and the next view that wants this one asks again.
			if (passing) return markPassingFailure(response);
			if (refused) refusedLists.add(response);
			messageListFetchedAt.set(response, Date.now());
			if (requestGeneration === messageCacheGeneration) {
				messageListCache.set(key, response);
				listCopyUsers.set(response, copyUser);
				if (ok && Array.isArray(response.messages)) {
					saveLocalAnswer(url, response, copyUser);
					if (copyUser !== null) forgetPutAside(response.messages);
				}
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
