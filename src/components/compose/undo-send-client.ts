import { authFetch, isAccountChanged } from "@/lib/auth/client";
import { hasAccountMoved, untilSameAccount } from "@/lib/auth/tab-account";
import { D1_PRIMARY_READ_HEADER } from "@/lib/d1-session-utils";
import { t } from "@/lib/i18n/translator";
import type { PendingUndoSend } from "./undo-send-types";

/** `gone`: the message can no longer be taken back; without an error its time simply ran out. */
export type UndoSendOutcome = { draftId: string } | { error: string | null; gone: boolean };

/** One Undo request per message at a time, whichever bar it was pressed on. */
const undoing = new Set<string>();
const listeners = new Set<() => void>();

export function isUndoing(messageId: string): boolean {
	return undoing.has(messageId);
}

/** For `useSyncExternalStore`. */
export function subscribeToUndoing(onChange: () => void): () => void {
	listeners.add(onChange);
	return () => {
		listeners.delete(onChange);
	};
}

function setUndoing(messageId: string, on: boolean) {
	if (on) undoing.add(messageId);
	else undoing.delete(messageId);
	for (const listener of listeners) listener();
}

const STATUS_TIMEOUT_MS = 10_000;

/** What the server has the message as now: `queued`, `sent`, `failed`, `draft`, or `gone`; null when it cannot be asked. */
async function sendStatus(messageId: string): Promise<string | null> {
	try {
		const response = await authFetch(`/api/messages/${encodeURIComponent(messageId)}`, {
			// The queue sent it, or an Undo whose answer never came took it back: no replica has to know yet.
			headers: { [D1_PRIMARY_READ_HEADER]: "1" },
			signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
		});
		if (response.status === 404) return "gone";
		if (!response.ok) return null;
		const data = (await response.json()) as { message?: { status?: string } };
		return data.message?.status ?? null;
	} catch {
		return null;
	}
}

const FIRST_CHECK_MS = 1_000;
const LONGEST_CHECK_MS = 10_000;
/** The provider may ask Kite to try again later: after this many answers (some 40 seconds) Sent tells the rest. */
const QUEUED_ANSWERS = 8;

/**
 * What became of a message whose undo window ended: asked until it is no longer waiting to go out, and for as long as
 * the server cannot be reached. Null when it still waits after a while, or another account is signed in by now.
 */
export async function settledSendStatus(messageId: string, signal: AbortSignal): Promise<string | null> {
	let queued = 0;
	for (let wait = FIRST_CHECK_MS; queued < QUEUED_ANSWERS; wait = Math.min(wait * 1.5, LONGEST_CHECK_MS)) {
		if (hasAccountMoved()) return null;
		await new Promise((resolve) => setTimeout(resolve, wait));
		if (signal.aborted) return null;
		const status = await sendStatus(messageId);
		if (status === "queued") queued += 1;
		else if (status !== null) return status;
	}
	return null;
}

/**
 * Takes a held message back as a draft. While another account is signed in the request waits for the message's own
 * account, for as long as the message is held: an Undo pressed after a switch is done as soon as the person is back.
 */
export async function requestUndoSend(target: PendingUndoSend): Promise<UndoSendOutcome> {
	setUndoing(target.messageId, true);
	try {
		return await takeBack(target);
	} finally {
		setUndoing(target.messageId, false);
	}
}

async function takeBack({ messageId, until }: PendingUndoSend): Promise<UndoSendOutcome> {
	let refusal: UndoSendOutcome = { error: t("Could not undo send"), gone: false };
	try {
		for (;;) {
			const left = AbortSignal.timeout(Math.max(0, until - Date.now()));
			const waited = await untilSameAccount(left).then(
				() => true,
				() => false,
			);
			// It goes out by itself.
			if (!waited) return { error: null, gone: true };
			const response = await authFetch("/api/send/undo", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ messageId }),
			});
			const data = (await response.json()) as { draftId?: string; error?: string; code?: string };
			if (isAccountChanged(data)) continue;
			if (response.ok && data.draftId) return { draftId: data.draftId };
			refusal = {
				error: data.error ?? t("Could not undo send"),
				gone: response.status === 404 || response.status === 409,
			};
			break;
		}
	} catch {
		// The answer was lost, which says nothing about the message.
	}
	// An Undo whose answer was lost may have been done, also when a second one is then refused.
	const status = await sendStatus(messageId);
	if (status === "draft") return { draftId: messageId };
	// Refused because it is on its way out, which can still fail: the bar follows it.
	if (refusal.gone && (status === "queued" || status === "failed"))
		return { error: t("Could not undo send"), gone: false };
	return refusal;
}
