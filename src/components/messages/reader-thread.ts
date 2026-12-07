import { authFetch } from "@/lib/auth/client";
import type { ReaderThreadResponse } from "./reader-thread-types";

type ReaderThreadResult = { ok: boolean; data: ReaderThreadResponse & { error?: string } };

/** How long a request started by the click waits for the reader that asked for it. */
const WARM_FOR_MS = 10_000;

const requests = new Map<string, Promise<ReaderThreadResult>>();
const warmed = new Map<string, { at: number; request: Promise<ReaderThreadResult> }>();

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
	if (requests.has(messageId)) return;
	const now = Date.now();
	for (const [id, entry] of warmed) if (now - entry.at >= WARM_FOR_MS) warmed.delete(id);
	const request = load(messageId);
	request.catch(() => undefined);
	warmed.set(messageId, { at: now, request });
}

/**
 * The reader's one request when a message opens (`/thread?detail=1`): the message, its conversation and the rest of
 * what the reader shows. The reader's loader and its conversation hook ask for it in the same render, so callers
 * share the request in flight.
 */
export function fetchReaderThread(messageId: string): Promise<ReaderThreadResult> {
	const pending = requests.get(messageId);
	if (pending) return pending;
	const warm = warmed.get(messageId);
	warmed.delete(messageId);
	const request = warm && Date.now() - warm.at < WARM_FOR_MS ? warm.request : load(messageId);
	requests.set(messageId, request);
	const done = () => requests.delete(messageId);
	request.then(done, done);
	return request;
}
