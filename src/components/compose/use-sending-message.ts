"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n/translator";
import { dropClosedMessage, keepClosedMessage, updateClosedMessage } from "./closed-message-store";
import type { ClosedMessage } from "./closed-message-types";
import { changesWhatIsRead, holdsMore, onNoDraft } from "./closed-message-utils";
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
	/** What the composer shows as it closes or is emptied, which is kept when it is not what was sent. */
	goneOn(shown: ComposeDraftSnapshot | null): void;
	/** What was changed since the click, as far as `goneOn` was told. */
	later(): ComposeDraftSnapshot | null;
	/**
	 * Sent, or the composer has the message back. What was written on stays kept: as a message of its own, or as that of
	 * `draftId` when the draft is still there.
	 */
	over(draftId?: string | null): void;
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
		let shown: ComposeDraftSnapshot | null = null;
		const stripped = (held: ComposeDraftSnapshot): ComposeDraftSnapshot => ({
			...held,
			payload: { ...held.payload, html: strip(held.payload.html) },
		});
		// Asked when it is needed: the pictures of a removed file are no difference, nor is a file its draft has by then.
		const later = (differs = holdsMore) => {
			const now = shown && stripped(shown);
			if (!now || !snapshot || !describeAs) return null;
			const { files } = describeAs(now, null);
			return differs({ ...now, attachments: files }, stripped(snapshot)) ? now : null;
		};
		const describe = (id: string | null) =>
			snapshot && describeAs ? describeAs(later() ?? stripped(snapshot), id) : null;
		const message = describe(draftId);
		const key = message?.key ?? "";
		if (message) {
			state.keys.add(key);
			keepClosedMessage({ ...message, sending: state.attended ? "attended" : "alone", saving: true });
		}
		const over = (id: string | null = null) => {
			state.keys.delete(key);
			// Its draft holds what was there at the click; without one, only what a reader would see is worth a notice.
			const more = later(id ? holdsMore : changesWhatIsRead) && describe(id);
			if (!more) return dropClosedMessage(key);
			const own = id ? more : { ...onNoDraft(more), later: true };
			updateClosedMessage(key, { ...own, sending: undefined, saving: false });
		};
		return {
			attended: () => state.attended,
			strip: (removed) => (strip = removed),
			storedFiles: (id) => describe(id)?.draft.attachments ?? [],
			goneOn: (now) => void (shown = now),
			later: () => later(),
			over,
			refused(reason, currentDraftId) {
				if (state.attended) {
					state.keys.delete(key);
					dropClosedMessage(key);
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
