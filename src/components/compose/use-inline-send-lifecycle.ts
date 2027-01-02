"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { focusText } from "./compose-frame";
import type { InlineComposerActions } from "./inline-composer-types";

/**
 * A docked reply after Send: hidden while it sends and while its Undo is offered or runs (`sentInline`), and kept
 * mounted all that time, even without its reader (`busyChange`). Once all of that is over it finishes with the
 * sent draft's id, which is then never offered to resume. A message that comes back into its composer takes the focus
 * with it, unless the person is somewhere else by then: on the page itself the next key is a mail shortcut.
 */
export function useInlineSendLifecycle(
	inline: InlineComposerActions | undefined,
	formRef: RefObject<HTMLFormElement | null>,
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

	const wasBusy = useRef(false);
	const onScreen = inline?.shown !== false;
	useEffect(() => {
		const back = wasBusy.current && !busy;
		wasBusy.current = busy;
		if (back && onScreen && document.activeElement === document.body) focusText(formRef.current);
	}, [busy, onScreen, formRef]);

	return { sentInline, setSentInline, sentDraftIdRef };
}
