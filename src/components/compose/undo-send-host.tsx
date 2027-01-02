"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { useCompose } from "./compose-context";
import { COMPOSE_TOAST_MS, ComposeToast, type ComposeToastState } from "./compose-toast";
import { UndoSendBar } from "./undo-send-bar";
import {
	endHeldSend,
	endUndoWindow,
	failHeldSend,
	heldSends,
	noHeldSends,
	openUndoneWith,
	subscribeToHeldSends,
	undoHeldSend,
} from "./undo-send-store";

/**
 * Shows the "Sending in …s" bar of every message in its undo window (rendered by FloatingComposer): sending closes the
 * composer, so the bar cannot belong to it. Undo opens the message in the composer again, with everything it had.
 */
export function UndoSendHost() {
	const { openDraftComposer } = useCompose();
	const held = useSyncExternalStore(subscribeToHeldSends, heldSends, noHeldSends);
	// After every render, because the opener acts on the composer as it was when it was made.
	useEffect(() => openUndoneWith(openDraftComposer));

	// The last word on a docked reply that closed when its countdown ended.
	const [said, setSaid] = useState<ComposeToastState>(null);
	useEffect(() => {
		if (!said) return;
		const timer = setTimeout(() => setSaid(null), COMPOSE_TOAST_MS);
		return () => clearTimeout(timer);
	}, [said]);

	return (
		<>
			{held.map((item) => (
				<UndoSendBar
					key={item.messageId}
					pending={item}
					onUndo={() => void undoHeldSend(item.messageId)}
					onFailed={(error) => failHeldSend(item.messageId, error)}
					onEnded={() => endUndoWindow(item.messageId)}
					onExpire={(toast) => {
						if (item.inline) setSaid(toast);
						endHeldSend(item.messageId, item.inline ? null : toast);
					}}
				/>
			))}
			<ComposeToast toast={said} />
		</>
	);
}
