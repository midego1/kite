"use client";

import { useEffect, useRef, useState } from "react";
import type { InlineComposerActions } from "./inline-composer-types";

/**
 * A docked reply after Send: hidden while it sends and while its Undo is offered or runs (`sentInline`), and kept
 * mounted all that time, even without its reader (`busyChange`). Once all of that is over it finishes with the
 * sent draft's id, which is then never offered to resume.
 */
export function useInlineSendLifecycle(
	inline: InlineComposerActions | undefined,
	state: { sending: boolean; pendingUndo: boolean; toast: boolean },
) {
	const [sentInline, setSentInline] = useState(false);
	const sentDraftIdRef = useRef<string | null>(null);
	const { sending, pendingUndo, toast } = state;
	const busy = sending || sentInline || pendingUndo;
	const done = sentInline && !sending && !pendingUndo && !toast;

	useEffect(() => {
		if (done) inline?.finish(sentDraftIdRef.current);
	}, [done, inline]);

	const busyChange = inline?.busyChange;
	useEffect(() => {
		busyChange?.(busy);
	}, [busyChange, busy]);

	return { sentInline, setSentInline, sentDraftIdRef };
}
