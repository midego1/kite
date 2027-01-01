"use client";

import { useRef, useSyncExternalStore, type FocusEvent } from "react";
import { isolateDirection } from "@/lib/bidi-utils";
import { requestConfirmation } from "@/components/ui/confirm-dialog-utils";
import { TOAST_SURFACE_CLASS } from "@/components/ui/toast-styles";
import { useT } from "@/lib/i18n/use-t";
import { cn } from "@/lib/utils";
import { closedMessages, dropClosedMessage, noClosedMessages, subscribeToClosedMessages } from "./closed-message-store";
import type { ClosedMessage } from "./closed-message-types";
import { useCompose } from "./compose-context";
import { ToastCard } from "./compose-toast";
import { InSendStack } from "./send-stack";

/** A long subject goes on to a next line instead of over the sidebar. */
const CARD_WIDTH = "max-w-[min(100%,42rem)] wrap-anywhere";

/** Says which closed messages are not saved, until each is opened again or given up (rendered by FloatingComposer). */
export function ClosedMessageHost() {
	const t = useT();
	const { openClosedMessage, open, placement, inlineFor, inlineSlot } = useCompose();
	// Not one that waits off screen for the answer to its send, after its reader was left.
	const underReply = open && placement === "inline" && inlineSlot?.messageId === inlineFor;
	const closed = useSyncExternalStore(subscribeToClosedMessages, closedMessages, noClosedMessages);
	/** Where the focus was before it came to a notice, which goes with the button it is on. */
	const cameFrom = useRef<HTMLElement | null>(null);

	function noteFocus(event: FocusEvent<HTMLDivElement>) {
		const from = event.relatedTarget;
		if (from instanceof HTMLElement && !from.closest("[data-kept-notice]")) cameFrom.current = from;
	}

	async function discard(message: ClosedMessage) {
		const back = cameFrom.current;
		const confirmed = await requestConfirmation({
			title: t("Discard these changes?"),
			description: t("What was not saved is gone for good."),
			confirmLabel: t("Discard"),
		});
		if (!confirmed) return;
		// A save still waiting does not go out, and a draft it is still creating does not stay.
		message.closing?.cancel();
		dropClosedMessage(message.key);
		// After the dialog has given the focus back to the button that is gone now.
		requestAnimationFrame(() => setTimeout(() => back?.isConnected && back.focus()));
	}

	function words({ draft, gone, sending, refusal, later }: ClosedMessage) {
		const named = draft.subject?.trim();
		// Each keeps its own direction, so the marks around it stay where they belong.
		const subject = named && isolateDirection(named);
		if (sending)
			return subject
				? t("“{subject}” has not been sent yet.", { subject })
				: t("The message you closed has not been sent yet.");
		if (refusal === null)
			return subject
				? t("It is not known whether “{subject}” was sent. Look in Sent before you send it again.", { subject })
				: t("It is not known whether the message you closed was sent. Look in Sent before you send it again.");
		if (refusal) {
			const reason = isolateDirection(refusal);
			return subject
				? t("“{subject}” was not sent ({reason}). Open it again to send it.", { subject, reason })
				: t("The message you closed was not sent ({reason}). Open it again to send it.", { reason });
		}
		if (later)
			return subject
				? t("What you changed in “{subject}” after you clicked Send was not sent. It is kept on this page only.", {
						subject,
					})
				: t("What you changed after you clicked Send was not sent. It is kept on this page only.");
		if (gone)
			return subject
				? t("“{subject}” was deleted or sent somewhere else. What you wrote is kept on this page only.", { subject })
				: t("The message you closed was deleted or sent somewhere else. What you wrote is kept on this page only.");
		return subject
			? t("“{subject}” is not saved. It is kept on this page only.", { subject })
			: t("The message you closed is not saved. It is kept on this page only.");
	}

	return (
		closed
			// While its composer is there, that says what is going on.
			.filter((message) => (message.sending ? message.sending === "alone" : !message.saving))
			.map((message) => (
				<InSendStack key={message.key}>
					<div
						// Waits, on a narrow screen, while a composer is open under it (globals.css).
						data-kept-notice=""
						data-under-reply={underReply ? "" : undefined}
						className="flex max-w-full justify-end"
						onFocus={noteFocus}
					>
						{message.sending ? (
							// Nothing to do about it here: opened again it could be sent twice.
							<div role="status" className={cn(TOAST_SURFACE_CLASS, "pointer-events-auto", CARD_WIDTH)}>
								{words(message)}
							</div>
						) : (
							<ToastCard
								toast={{ type: "error", message: words(message) }}
								actions={[
									{ label: t("Open again"), run: () => openClosedMessage(message, cameFrom.current) },
									{ label: t("Discard"), run: () => void discard(message) },
								]}
								className={cn("pointer-events-auto flex-wrap justify-end [&>span]:basis-56", CARD_WIDTH)}
							/>
						)}
					</div>
				</InSendStack>
			))
	);
}
