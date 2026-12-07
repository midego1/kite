import { authFetch, getClientSessionKey } from "@/lib/auth/client";
import type { ReaderThreadResponse } from "./reader-thread-types";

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
	const now = Date.now();
	for (const [id, entry] of warmed) if (now - entry.at >= WARM_FOR_MS) warmed.delete(id);
	const request = load(messageId);
	request.catch(() => undefined);
	warmed.set(key, { at: now, request });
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
