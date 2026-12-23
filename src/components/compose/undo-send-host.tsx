"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import toast from "react-hot-toast";
import { beginUnfinishedWork } from "@/lib/auth/tab-account";
import { useCompose } from "./compose-context";
import { UndoSendBar } from "./undo-send-bar";
import { requestUndoSend } from "./undo-send-client";
import type { PendingUndoSend } from "./undo-send-types";
import { UNDO_SAFETY_MARGIN_MS } from "./undo-send-utils";
import { useT } from "@/lib/i18n/use-t";

/*
 * Sending closes the composer, so the "Sending in …s" bar cannot belong to it: this module holds the bars of the
 * messages in their undo window, one each, and UndoSendHost (rendered by FloatingComposer) shows them. Undo takes its
 * message back as a draft and opens it in the composer again, with everything it had.
 */
let pending: PendingUndoSend[] = [];
const NONE: PendingUndoSend[] = [];
const listeners = new Set<() => void>();
/** While an Undo is offered, a switch of account in another tab does not reload this one. */
let endWork: (() => void) | null = null;

function setPending(next: PendingUndoSend[]) {
	pending = next;
	if (next.length > 0) endWork ??= beginUnfinishedWork(true);
	else {
		endWork?.();
		endWork = null;
	}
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
 * A docked reply shows its own bar. If it is replaced while the window is still open (another reply, a new message),
 * the bar moves to the host instead of going away with it.
 */
export function useUndoHandoff(held: PendingUndoSend | null) {
	const latest = useRef(held);
	useEffect(() => {
		latest.current = held;
	});
	const offered = held !== null;
	useEffect(() => (offered ? beginUnfinishedWork(true) : undefined), [offered]);
	useEffect(
		() => () => {
			const last = latest.current;
			if (last && last.until - UNDO_SAFETY_MARGIN_MS > Date.now()) beginUndoSend(last);
		},
		[],
	);
}

/** One Undo request per message at a time, so a double click cannot ask twice. */
const undoing = new Set<string>();

export function UndoSendHost() {
	const t = useT();
	const { openDraftComposer } = useCompose();
	const held = useSyncExternalStore(
		subscribe,
		() => pending,
		() => NONE,
	);

	// The bar stays up while the request runs, so a failure that leaves the message held keeps its Undo, Send now and
	// whatever state the bar was in; only an answer that says the message is gone or already out removes it.
	async function undo(target: PendingUndoSend) {
		if (undoing.has(target.messageId)) return;
		undoing.add(target.messageId);
		const outcome = await requestUndoSend(target);
		undoing.delete(target.messageId);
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

	return held.map((item) => (
		<UndoSendBar
			key={item.messageId}
			pending={item}
			onUndo={() => void undo(item)}
			onExpire={(result) => {
				endUndoSend(item);
				if (result) (result.type === "error" ? toast.error : toast.success)(result.message);
			}}
		/>
	));
}
