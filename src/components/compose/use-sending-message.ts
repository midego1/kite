"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n/translator";
import { dropClosedMessage, keepClosedMessage, updateClosedMessage } from "./closed-message-store";
import type { ClosedMessage } from "./closed-message-types";
import type { LastingNotice } from "./compose-toast";
import type { ComposeDraftSnapshot, ComposeStoredAttachment } from "./types";
import type { StripPictures } from "./use-pending-removals";

export type SendingMessage = {
	/** The composer is there and on screen, so what becomes of the message is for it to show. */
	attended(): boolean;
	/** Files were removed since the click: takes their pictures out of the text. */
	strip(removed: StripPictures): void;
	/** The files its draft holds, as far as is known. */
	storedFiles(draftId: string | null): ComposeStoredAttachment[];
	/** Sent, or the composer has the message back. */
	over(): void;
	/**
	 * The message was not sent (`reason` says why), or it is not known whether it was (null). True when its composer is
	 * there to take it back, which then shows `doubt` for the second; otherwise it stays kept, as the message of draft
	 * `draftId`, and its notice says it.
	 */
	refused(reason: string | null, draftId: string | null): boolean;
};

/**
 * Keeps a message from the click on Send until the server has answered (closed-message-store.ts): leaving the page asks
 * first, and once its composer has closed a notice says that it has not been sent. No composer opens it meanwhile, so it
 * cannot go out twice. A docked reply whose reader is gone (`shown` false) lives on where nobody sees it, which counts
 * as closed until a reader shows it again.
 */
export function useSendingMessage(shown = true) {
	const own = useRef({ attended: false, keys: new Set<string>() });
	const [unknown, setUnknown] = useState(false);
	// A layout effect, so no answer arrives between the composer leaving the screen and this knowing it.
	useLayoutEffect(() => {
		const state = own.current;
		const attend = (attended: boolean) => {
			state.attended = attended;
			for (const key of state.keys) updateClosedMessage(key, { sending: attended ? "attended" : "alone" });
		};
		if (!shown) return;
		attend(true);
		return () => attend(false);
	}, [shown]);
	const doubt: LastingNotice | null = unknown
		? {
				message: t("It is not known whether this message was sent. Look in Sent before you send it again."),
				dismiss: () => setUnknown(false),
			}
		: null;

	/** `describeAs` turns `snapshot`, what the composer held at the click, into what is kept (`useDraftAutosave`). */
	function beginSending(
		snapshot: ComposeDraftSnapshot | null,
		describeAs: ((snapshot: ComposeDraftSnapshot, draftId: string | null) => ClosedMessage) | null,
		draftId: string | null,
	): SendingMessage {
		const state = own.current;
		setUnknown(false);
		let strip: StripPictures = (html) => html;
		const describe = (id: string | null) =>
			snapshot && describeAs
				? describeAs({ ...snapshot, payload: { ...snapshot.payload, html: strip(snapshot.payload.html) } }, id)
				: null;
		const message = describe(draftId);
		const key = message?.key ?? "";
		if (message) {
			state.keys.add(key);
			keepClosedMessage({ ...message, sending: state.attended ? "attended" : "alone", saving: true });
		}
		const over = () => {
			state.keys.delete(key);
			dropClosedMessage(key);
		};
		return {
			attended: () => state.attended,
			strip: (removed) => (strip = removed),
			storedFiles: (id) => describe(id)?.draft.attachments ?? [],
			over,
			refused(reason, currentDraftId) {
				if (state.attended) {
					over();
					setUnknown(reason === null);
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
	}

	return { beginSending, doubt };
}
