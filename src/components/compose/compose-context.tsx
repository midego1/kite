"use client";

import { createContext, useContext, useRef, useState } from "react";
import type { ReactNode } from "react";
import { keptMessage } from "./closed-message-store";
import type { ClosedMessage } from "./closed-message-types";
import { composerAsked } from "./late-reply";
import { useSendHolds } from "./use-send-holds";
import type { LateReply, OpenRequest, SendHold } from "./use-send-holds-types";

/** Where the open composer shows: the floating window, or docked in the reader under the message (Zero's reply). */
export type ComposePlacement = "popup" | "inline";
/** What a docked draft is, so `r`, `a`, `f` and the reply box resume only a draft of their own kind. */
export type InlineDraftKind = "reply" | "replyAll" | "forward";
/** A collapsed docked draft: the reader it was docked in, the message it answers and what it is. */
type CollapsedDraft = { messageId: string; draftId: string; kind: InlineDraftKind; source: string | null };
export type InlineOptions = { inlineFor?: string | null; kind?: InlineDraftKind; source?: string | null };
/** The element under the open message where the docked composer is shown (inline-reply-composer.tsx). */
export type InlineSlot = { messageId: string; element: HTMLElement };

type ComposeContextValue = {
	open: boolean;
	draftId: string | null;
	placement: ComposePlacement;
	/** With an inline placement, the open message whose reader hosts the composer. */
	inlineFor: string | null;
	openComposer: () => void;
	/** `late` for a reply that opens only while the person has not gone on with something else (late-reply.ts). */
	openDraftComposer: (draftId: string, options?: InlineOptions, late?: LateReply) => void;
	/**
	 * Opens the floating composer with a message that was closed before its draft held it. `returnTo` takes the focus
	 * when that composer closes.
	 */
	openClosedMessage: (message: ClosedMessage, returnTo?: HTMLElement | null) => void;
	/** The message the floating composer was opened with that way. */
	closedMessage: ClosedMessage | null;
	/** Moves the docked draft (by default the one it opened with) into the floating composer. */
	popOut: (draftId?: string | null) => void;
	closeComposer: () => void;
	/** Closes a docked reply but remembers its draft, so the reply box under that message resumes it. */
	collapseInline: (draftId?: string | null) => void;
	/** Closes a docked reply whose draft is gone (sent or deleted), so nothing offers to resume it. */
	finishInline: (draftId?: string | null) => void;
	/** A docked reply's send was undone: its draft is this one now, and the one it opened with is gone. */
	redockInline: (draftId: string) => void;
	/** The docked reply last collapsed with Esc or Close, by the message it answers. */
	collapsed: CollapsedDraft | null;
	inlineSlot: InlineSlot | null;
	setInlineSlot: (slot: InlineSlot | null) => void;
	/** Rises when "New message" is asked for while the floating composer is already open (glass design). */
	recall: number;
	/** Keeps the composer slot from the Send click until the server answers (use-send-holds.ts). */
	holdForSend: () => SendHold;
};

const ComposeContext = createContext<ComposeContextValue | null>(null);

export function useCompose() {
	const ctx = useContext(ComposeContext);
	if (!ctx) throw new Error("useCompose must be used within ComposeProvider");
	return ctx;
}

/** The reply box under the open message, which takes the focus back when a docked reply closes. */
const REPLY_BOX_SELECTOR = "[data-reply-box]";

export function ComposeProvider({ children }: { children: ReactNode }) {
	const [open, setOpen] = useState(false);
	const [draftId, setDraftId] = useState<string | null>(null);
	const [closedMessage, setClosedMessage] = useState<ClosedMessage | null>(null);
	/** The draft an undone docked reply goes on with, in place of the one it opened with. */
	const [redocked, setRedocked] = useState<string | null>(null);
	const [placement, setPlacement] = useState<ComposePlacement>("popup");
	const [inlineFor, setInlineFor] = useState<string | null>(null);
	const [collapsed, setCollapsed] = useState<CollapsedDraft | null>(null);
	const [inlineKind, setInlineKind] = useState<InlineDraftKind>("reply");
	const [inlineSource, setInlineSource] = useState<string | null>(null);
	const [inlineSlot, setInlineSlot] = useState<InlineSlot | null>(null);
	const opener = useRef<HTMLElement | null>(null);
	const [recall, setRecall] = useState(0);
	const { holdForSend, defer, isSent } = useSendHolds(show);

	function rememberOpener() {
		opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	}

	function close() {
		const wasInline = placement === "inline";
		setOpen(false);
		setDraftId(null);
		setClosedMessage(null);
		setRedocked(null);
		setPlacement("popup");
		setInlineFor(null);
		const previous = opener.current;
		opener.current = null;
		requestAnimationFrame(() => {
			// A composer that was waiting for this one has opened meanwhile and keeps the focus.
			if (document.activeElement?.closest("[data-compose-sheet]")) return;
			// A docked reply gives the focus to the reply box that replaces it.
			const replyBox = wasInline ? document.querySelector<HTMLElement>(REPLY_BOX_SELECTOR) : null;
			if (replyBox) replyBox.focus();
			else if (previous?.isConnected) previous.focus();
		});
	}

	function forget(...ids: (string | null | undefined)[]) {
		setCollapsed((current) => (current && ids.includes(current.draftId) ? null : current));
	}

	/** The docked reply stays resumable from its reply box, unless it was sent: that draft is gone. */
	function resumeLater(id: string | null) {
		if (placement === "inline" && inlineFor && id && !isSent(id))
			setCollapsed({ messageId: inlineFor, draftId: id, kind: inlineKind, source: inlineSource });
	}

	/** Another composer takes the place of the docked reply, if one is open. */
	function keepInline(nextDraftId: string | null) {
		const docked = redocked ?? draftId;
		forget(nextDraftId);
		if (open && docked !== nextDraftId) resumeLater(docked);
		setRedocked(null);
	}

	function showNew() {
		// The glass design never swaps out a message being written for an empty one: the open composer comes forward.
		const glass = document.documentElement.dataset.design === "glass";
		if (glass && open && placement === "popup") {
			setRecall((count) => count + 1);
			return;
		}
		if (glass) keepInline(null);
		if (!open) rememberOpener();
		setDraftId(null);
		setClosedMessage(null);
		setRedocked(null);
		setPlacement("popup");
		setInlineFor(null);
		setOpen(true);
	}

	function showDraft(nextDraftId: string, options?: InlineOptions) {
		if (!open) rememberOpener();
		keepInline(nextDraftId);
		setDraftId(nextDraftId);
		setClosedMessage(null);
		setPlacement(options?.inlineFor ? "inline" : "popup");
		setInlineFor(options?.inlineFor ?? null);
		setInlineKind(options?.kind ?? "reply");
		setInlineSource(options?.source ?? null);
		setOpen(true);
	}

	function showClosed(message: ClosedMessage, returnTo?: HTMLElement | null) {
		// Asked for from a notice, which is gone by the time this composer closes.
		if (!open) rememberOpener();
		if (!open && returnTo) opener.current = returnTo;
		keepInline(message.draftId);
		setDraftId(message.draftId);
		setClosedMessage(message);
		setPlacement("popup");
		setInlineFor(null);
		setOpen(true);
	}

	/** Opens it now, or once the send under way has been answered. */
	function ask(request: OpenRequest) {
		// A reply counted when it was started; whatever is asked for on purpose takes its place.
		if (!request.late) composerAsked(request.draftId);
		if (!defer(request)) show(request);
	}

	function show({ draftId: nextDraftId, options, closed, returnTo, late }: OpenRequest) {
		if (late && !late.mayOpen()) return;
		// Saved or given up while it waited for a send: the draft is the message now, and a discarded one stays gone.
		const kept = closed && keptMessage(closed.key);
		if (kept) showClosed(kept, returnTo);
		else if (nextDraftId) showDraft(nextDraftId, options);
		else if (!closed) showNew();
	}

	return (
		<ComposeContext.Provider
			value={{
				open,
				collapsed,
				draftId,
				placement,
				inlineFor,
				inlineSlot,
				setInlineSlot,
				recall,
				holdForSend,
				openComposer: () => ask({ draftId: null }),
				openDraftComposer: (nextDraftId, options, late) => ask({ draftId: nextDraftId, options, late }),
				closedMessage,
				openClosedMessage: (message, returnTo) => ask({ draftId: message.draftId, closed: message, returnTo }),
				popOut: (poppedDraftId) => {
					forget(poppedDraftId, redocked, draftId);
					setRedocked(null);
					if (poppedDraftId) setDraftId(poppedDraftId);
					setPlacement("popup");
					setInlineFor(null);
				},
				closeComposer: () => {
					forget(draftId);
					close();
				},
				collapseInline: (collapsedDraftId) => {
					resumeLater(collapsedDraftId ?? redocked ?? draftId);
					close();
				},
				redockInline: setRedocked,
				finishInline: (finishedDraftId) => {
					forget(finishedDraftId, redocked, draftId);
					close();
				},
			}}
		>
			{children}
		</ComposeContext.Provider>
	);
}
