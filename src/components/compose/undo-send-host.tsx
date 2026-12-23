"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import toast from "react-hot-toast";
import { useCompose } from "./compose-context";
import { COMPOSE_TOAST_MS, ComposeToast, type ComposeToastState } from "./compose-toast";
import { UndoSendBar } from "./undo-send-bar";
import { isUndoing, requestUndoSend } from "./undo-send-client";
import type { PendingUndoSend } from "./undo-send-types";
import { useT } from "@/lib/i18n/use-t";

/*
 * Sending closes the composer, so the "Sending in …s" bar cannot belong to it: this module holds the bars of the
 * messages in their undo window, one each, and UndoSendHost (rendered by FloatingComposer) shows them. Undo takes its
 * message back as a draft and opens it in the composer again, with everything it had.
 */
let pending: PendingUndoSend[] = [];
const NONE: PendingUndoSend[] = [];
const listeners = new Set<() => void>();

function setPending(next: PendingUndoSend[]) {
	pending = next;
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Messages taken back or gone out: whatever still holds their bar, a composer that closes included, brings none back. */
const ended = new Set<string>();

/** Hands the undo bar of a message just sent to the host, so it outlives the composer that sent it. */
export function beginUndoSend(held: PendingUndoSend) {
	if (ended.has(held.messageId)) return;
	setPending([...pending.filter((item) => item.messageId !== held.messageId), held]);
}

/** The message is no longer held: its bar goes, also one a composer handed over while its Undo was on its way. */
export function endUndoSend(target: PendingUndoSend) {
	ended.add(target.messageId);
	setPending(pending.filter((item) => item.messageId !== target.messageId));
}

/**
 * A docked reply shows its own bar until the countdown ends, and then hands the message over, so it can close while
 * the host follows it. If it is replaced before that (another reply, a new message), the bar moves to the host too.
 */
export function useUndoHandoff(held: PendingUndoSend | null) {
	const latest = useRef(held);
	useEffect(() => {
		latest.current = held;
	});
	useEffect(
		() => () => {
			const last = latest.current;
			if (last) beginUndoSend(last);
		},
		[],
	);
}

export function UndoSendHost() {
	const t = useT();
	const { openDraftComposer } = useCompose();
	const held = useSyncExternalStore(
		subscribe,
		() => pending,
		() => NONE,
	);

	const [said, setSaid] = useState<ComposeToastState>(null);
	useEffect(() => {
		if (!said) return;
		const timer = setTimeout(() => setSaid(null), COMPOSE_TOAST_MS);
		return () => clearTimeout(timer);
	}, [said]);

	// The bar stays up while the request runs, so a failure that leaves the message held keeps its Undo, Send now and
	// whatever state the bar was in; only an answer that says the message is gone or already out removes it.
	async function undo(target: PendingUndoSend) {
		if (isUndoing(target.messageId)) return;
		const outcome = await requestUndoSend(target);
		if ("sent" in outcome) {
			endUndoSend(target);
			toast.success(t("Message sent"));
			window.dispatchEvent(new CustomEvent("kite:messages-changed", { detail: { changedIds: [] } }));
			return;
		}
		if (!("draftId" in outcome)) {
			if (outcome.gone) endUndoSend(target);
			if (outcome.error) toast.error(outcome.error);
			return;
		}
		endUndoSend(target);
		openDraftComposer(outcome.draftId);
		toast.success(t("Sending undone"));
		window.dispatchEvent(new CustomEvent("kite:messages-changed", { detail: { changedIds: [] } }));
	}

	return (
		<>
			{held.map((item) => (
				<UndoSendBar
					key={item.messageId}
					pending={item}
					onUndo={() => void undo(item)}
					onExpire={(result) => {
						endUndoSend(item);
						if (!result) return;
						if (item.fromComposer) setSaid(result);
						else (result.type === "error" ? toast.error : toast.success)(result.message);
					}}
				/>
			))}
			<ComposeToast toast={said} />
		</>
	);
}
