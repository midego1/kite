"use client";

import { useEffect, useSyncExternalStore } from "react";
import { useCompose } from "./compose-context";
import { UndoSendBar } from "./undo-send-bar";
import {
	endHeldSend,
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

	return held.map((item) => (
		<UndoSendBar
			key={item.messageId}
			pending={item}
			onUndo={() => void undoHeldSend(item.messageId)}
			onFailed={(error) => failHeldSend(item.messageId, error)}
			onExpire={(toast) => endHeldSend(item.messageId, toast)}
		/>
	));
}
