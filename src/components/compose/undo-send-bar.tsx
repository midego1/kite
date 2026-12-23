"use client";

import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { TOAST_ACTION_CLASS, TOAST_SURFACE_CLASS } from "@/components/ui/toast-styles";
import type { ComposeToastState } from "./compose-toast";
import { InSendStack } from "./send-stack";
import { requestSendNow } from "./send-now-client";
import { isUndoing, settledSendStatus, subscribeToUndoing } from "./undo-send-client";
import { UNDO_SAFETY_MARGIN_MS, sentMessageHref, undoCountdownSeconds } from "./undo-send-utils";
import type { SendingBarProps, UndoSendBarProps } from "./undo-send-types";
import { beginUnfinishedWork } from "@/lib/auth/tab-account";
import { useT } from "@/lib/i18n/use-t";

// The stack's corner caps the width, so the subject link truncates before the bar runs off a phone.
const BAR_CLASS = `${TOAST_SURFACE_CLASS} pointer-events-auto flex max-w-full items-center gap-4`;

export function SendingBar({ onUndo, undoRequested }: SendingBarProps) {
	const t = useT();
	return (
		<InSendStack>
			<div role="status" className={BAR_CLASS}>
				<span>{undoRequested ? t("Undoing…") : t("Sending…")}</span>
				{onUndo && !undoRequested && (
					<button type="button" className={TOAST_ACTION_CLASS} onClick={onUndo}>
						{t("Undo")}
					</button>
				)}
			</div>
		</InSendStack>
	);
}

export function UndoSendBar({ pending, onUndo, onExpire, onEnded }: UndoSendBarProps) {
	const t = useT();
	const { until, messageId, snapshot } = pending;
	const [now, setNow] = useState(() => Date.now());
	const [sendingNow, setSendingNow] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [failedFor, setFailedFor] = useState<string | null>(null);
	// The message the bar has finished with, so a window ending, a Send now answer and a dismissal act once between them.
	const settledFor = useRef<string | null>(null);
	const failed = failedFor === messageId;
	const remainingMs = until - UNDO_SAFETY_MARGIN_MS - now;
	const ended = remainingMs <= 0;
	const undoing = useSyncExternalStore(
		subscribeToUndoing,
		() => isUndoing(messageId),
		() => false,
	);

	// The composer around the bar draws often, which must not start the check below over again.
	const expire = useRef(onExpire);
	const handOver = useRef(onEnded);
	useEffect(() => {
		expire.current = onExpire;
		handOver.current = onEnded;
	});
	const settle = useCallback(
		(toast: ComposeToastState) => {
			if (settledFor.current === messageId) return;
			settledFor.current = messageId;
			expire.current(toast);
		},
		[messageId],
	);

	useEffect(() => {
		if (failed || ended) return;
		const timer = setTimeout(() => setNow(Date.now()), Math.min(250, remainingMs));
		return () => clearTimeout(timer);
	}, [failed, ended, remainingMs]);

	// While this can still change something, a switch of account in another tab does not reload this one. Only a message
	// that still counts down goes out by itself.
	const work = failed || (ended && undoing) ? "unfinished" : ended ? null : "held";
	// Before anything else runs, so there is no moment without it between the composer and this bar.
	useLayoutEffect(() => (work ? beginUnfinishedWork(work === "held") : undefined), [work]);

	// The queue releases the message just after the bar hides, and an Undo may still be on its way: what the bar says
	// last is what the server has.
	useEffect(() => {
		if (failed || !ended || undoing) return;
		if (handOver.current) {
			settledFor.current = messageId;
			handOver.current();
			return;
		}
		const stop = new AbortController();
		void settledSendStatus(messageId, stop.signal).then((status) => {
			if (stop.signal.aborted) return;
			if (status === "failed") setFailedFor(messageId);
			else if (status === "sent") settle({ type: "success", message: t("Message sent") });
			else if (status === "draft") settle({ type: "success", message: t("Sending undone") });
			else settle(null);
			// Sent no longer reads "Sending…".
			window.dispatchEvent(new CustomEvent("kite:messages-changed", { detail: { changedIds: [] } }));
		});
		return () => stop.abort();
	}, [failed, ended, undoing, messageId, settle, t]);

	async function sendNow() {
		setSendingNow(true);
		setError(null);
		const outcome = await requestSendNow(messageId);
		// The window ended meanwhile (or the bar moved on): the answer no longer concerns anything on screen.
		if (settledFor.current === messageId) return;
		window.dispatchEvent(new CustomEvent("kite:messages-changed", { detail: { changedIds: [] } }));
		if (outcome.ok) {
			settle({ type: "success", message: t("Message sent") });
			return;
		}
		setSendingNow(false);
		setError(outcome.error);
		if (outcome.failed) setFailedFor(messageId);
	}

	if (!failed && ended) return undoing ? <SendingBar undoRequested /> : null;
	return (
		<InSendStack>
			<div role="status" className={BAR_CLASS}>
				<span className="flex min-w-0 items-baseline gap-1">
					<span className="shrink-0 whitespace-nowrap">
						{failed
							? t("Sending failed:")
							: (error ?? t("Sending in {seconds}s:", { seconds: undoCountdownSeconds(until, now) }))}
					</span>
					<Link dir="auto" href={sentMessageHref(messageId)} className="min-w-0 max-w-56 truncate underline">
						{snapshot.subject || t("(no subject)")}
					</Link>
				</span>
				{!failed && (
					<button type="button" className={TOAST_ACTION_CLASS} onClick={() => void sendNow()} disabled={sendingNow}>
						{t("Send now")}
					</button>
				)}
				<button type="button" className={TOAST_ACTION_CLASS} onClick={onUndo} disabled={sendingNow}>
					{failed ? t("Edit") : t("Undo")}
				</button>
				{failed && (
					<button
						type="button"
						className={TOAST_ACTION_CLASS}
						onClick={() => settle({ type: "error", message: error ?? t("Sending failed") })}
					>
						{t("Dismiss")}
					</button>
				)}
			</div>
		</InSendStack>
	);
}
