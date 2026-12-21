import { authFetch, getClientSessionKey } from "@/lib/auth/client";
import { getCachedMessageDetail, rememberConversation, rememberMessageDetail } from "@/lib/messages/detail-cache";
import type { ReaderThreadResponse } from "./reader-thread-types";
import { conversationOf, detailFromThread } from "./reader-thread-utils";

type ReaderThreadResult = { ok: boolean; data: ReaderThreadResponse & { error?: string } };

/** How long a request started by the click waits for the reader that asked for it. */
const WARM_FOR_MS = 10_000;

const requests = new Map<string, Promise<ReaderThreadResult>>();
const warmed = new Map<string, { at: number; request: Promise<ReaderThreadResult> }>();

/** Requests are shared within the session that started them: an account switch never reuses another's answer. */
const requestKey = (messageId: string) => `${getClientSessionKey()}:${messageId}`;

function load(messageId: string): Promise<ReaderThreadResult> {
	return authFetch(`/api/messages/${encodeURIComponent(messageId)}/thread?detail=1`).then(async (response) => ({
		ok: response.ok,
		data: (await response.json()) as ReaderThreadResult["data"],
	}));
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
 * request over, so stepping quickly asks once. Nothing is asked for a message already held, or with data saving on.
 */
export function warmNeighbourThread(messageId: string): void {
	const key = requestKey(messageId);
	forgetOldWarmed();
	if (requests.has(key) || warmed.has(key)) return;
	if (getCachedMessageDetail(messageId)?.body) return;
	if ((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) return;
	const sessionKey = getClientSessionKey();
	const request = load(messageId);
	warmed.set(key, { at: Date.now(), request });
	request
		.then(({ ok, data }) => {
			if (!ok) return;
			const detail = detailFromThread(messageId, data);
			// A reader that opened the message meanwhile has stored its own answer, which is not replaced.
			if (!detail || getCachedMessageDetail(messageId)?.body) return;
			rememberMessageDetail(messageId, { ...detail, warmed: true }, sessionKey);
			rememberConversation(messageId, conversationOf(data), sessionKey);
		})
		.catch(() => undefined);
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
	const done = () => requests.delete(key);
	request.then(done, done);
	return request;
}
