"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import { t } from "@/lib/i18n/translator";
import type { OpenRequest, SendHold } from "./use-send-holds-types";

/**
 * Keeps the composer slot while a send is on its way. Without this, a composer opened before the server answers would
 * replace the sending one, which then closes the new composer when its answer arrives, and loses its message without
 * a word if the send failed. A composer asked for meanwhile opens only if the send is accepted, which its notice says;
 * after a failure or an early Undo the sending composer comes back instead. The draft being sent is never opened for editing: it is deleted once the send
 * is accepted, along with anything typed into it. A reply that waits is not wanted any more once the person goes on with
 * something else (`late`): then, and whenever it does not open, its draft is deleted.
 */
export function useSendHolds(open: (request: OpenRequest) => void) {
	const state = useRef({ sending: 0, drafts: new Set<string>(), waiting: null as OpenRequest | null });
	const [ready, setReady] = useState<OpenRequest | null>(null);
	const latestOpen = useRef(open);
	useEffect(() => {
		latestOpen.current = open;
	});
	useEffect(() => {
		if (!ready) return;
		// Opened from an effect, after the commit that closed (or parked) the composer that was sending.
		// eslint-disable-next-line react-hooks/set-state-in-effect
		setReady(null);
		latestOpen.current(ready);
	}, [ready]);
	useEffect(() => {
		const current = state.current;
		return () => {
			current.waiting?.late?.drop();
			current.waiting = null;
		};
	}, []);

	const holdForSend = useCallback((): SendHold => {
		const drafts: string[] = [];
		let held = true;
		state.current.sending += 1;
		return {
			draft(id) {
				if (!id) return;
				drafts.push(id);
				state.current.drafts.add(id);
			},
			done(accepted, sent = accepted) {
				if (!held) return;
				held = false;
				const current = state.current;
				current.sending -= 1;
				if (!sent) for (const id of drafts) current.drafts.delete(id);
				if (current.sending > 0) return;
				const next = current.waiting;
				current.waiting = null;
				if (accepted && next) setReady(next);
				else next?.late?.drop();
			},
		};
	}, []);

	/** True when the composer asked for cannot open now. */
	const defer = useCallback((request: OpenRequest): boolean => {
		const current = state.current;
		if (request.draftId && current.drafts.has(request.draftId)) {
			toast(t("This draft is on its way. Undo the send to edit it."), { id: "compose-draft-sending" });
			return true;
		}
		if (current.sending === 0) return false;
		current.waiting?.late?.drop(request.draftId);
		current.waiting = request;
		const notice = request.late
			? t("Sending first. The new message opens if the send goes through, unless you go on with something else.")
			: t("Sending first. The new message opens if the send goes through.");
		toast(notice, { id: "compose-waiting", duration: request.late ? 4000 : 2500 });
		return true;
	}, []);

	/** Whether this draft is being sent or was sent, so nothing may offer to resume it. */
	const isSent = useCallback((draftId: string) => state.current.drafts.has(draftId), []);

	return { holdForSend, defer, isSent };
}
