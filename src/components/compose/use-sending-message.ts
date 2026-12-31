"use client";

import { useLayoutEffect, useRef } from "react";
import { dropClosedMessage, keepClosedMessage, updateClosedMessage } from "./closed-message-store";
import type { ClosedMessage } from "./closed-message-types";
import type { ComposeDraftSnapshot, ComposeStoredAttachment } from "./types";
import type { StripPictures } from "./use-pending-removals";

export type SendingMessage = {
	/** The composer is still there, so what becomes of the message is for it to show. */
	attended(): boolean;
	/** Files were removed since the click: takes their pictures out of the text. */
	strip(removed: StripPictures): void;
	/** The files its draft holds, as far as is known. */
	storedFiles(draftId: string | null): ComposeStoredAttachment[];
	/** Sent, or the composer has the message back. */
	over(): void;
	/**
	 * The message was not sent. True when its composer is there to take it back; otherwise it stays kept, as the message
	 * of draft `draftId`, and its notice gives `reason`.
	 */
	refused(reason: string, draftId: string | null): boolean;
};

/**
 * Keeps a message from the click on Send until the server has answered (closed-message-store.ts): leaving the page asks
 * first, and once its composer has closed a notice says that it has not been sent. No composer opens it meanwhile, so it
 * cannot go out twice.
 */
export function useSendingMessage() {
	const own = useRef({ mounted: false, keys: new Set<string>() });
	// A layout effect, so no answer arrives between the composer leaving the page and this knowing it.
	useLayoutEffect(() => {
		const state = own.current;
		state.mounted = true;
		return () => {
			state.mounted = false;
			for (const key of state.keys) updateClosedMessage(key, { sending: "alone" });
		};
	}, []);

	/** `describeAs` turns `snapshot`, what the composer held at the click, into what is kept (`useDraftAutosave`). */
	return function begin(
		snapshot: ComposeDraftSnapshot | null,
		describeAs: ((snapshot: ComposeDraftSnapshot, draftId: string | null) => ClosedMessage) | null,
		draftId: string | null,
	): SendingMessage {
		const state = own.current;
		let strip: StripPictures = (html) => html;
		const describe = (id: string | null) =>
			snapshot && describeAs
				? describeAs({ ...snapshot, payload: { ...snapshot.payload, html: strip(snapshot.payload.html) } }, id)
				: null;
		const message = describe(draftId);
		const key = message?.key ?? "";
		if (message) {
			state.keys.add(key);
			keepClosedMessage({ ...message, sending: "attended", saving: true });
		}
		const over = () => {
			state.keys.delete(key);
			dropClosedMessage(key);
		};
		return {
			attended: () => state.mounted,
			strip: (removed) => (strip = removed),
			storedFiles: (id) => describe(id)?.draft.attachments ?? [],
			over,
			refused(reason, currentDraftId) {
				if (state.mounted) {
					over();
					return true;
				}
				state.keys.delete(key);
				updateClosedMessage(key, {
					...describe(currentDraftId),
					sending: undefined,
					saving: false,
					refusal: reason,
				});
				return false;
			},
		};
	};
}
