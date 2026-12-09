"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** A little over the panel's 300ms width transition, for when no transition ends (reduced motion). */
const CLOSE_FALLBACK_MS = 320;

/**
 * Whether the editor panel beside the list is open. It opens two animation frames after it is asked to, so that it
 * slides in, and `discard` drops its content only after a close that was asked for: however late those frames come, a
 * panel that is about to open is never taken for one that has closed.
 */
export function useEditorPanel(discard: () => void) {
	const [open, setOpen] = useState(false);
	const [closing, setClosing] = useState(false);
	const frame = useRef(0);

	const finishClose = useCallback(() => {
		setClosing(false);
		discard();
	}, [discard]);

	useEffect(() => {
		if (!closing) return;
		const timeout = window.setTimeout(finishClose, CLOSE_FALLBACK_MS);
		return () => window.clearTimeout(timeout);
	}, [closing, finishClose]);

	useEffect(() => () => cancelAnimationFrame(frame.current), []);

	function reveal() {
		cancelAnimationFrame(frame.current);
		setClosing(false);
		setOpen(false);
		frame.current = requestAnimationFrame(() => {
			frame.current = requestAnimationFrame(() => setOpen(true));
		});
	}
	function close() {
		cancelAnimationFrame(frame.current);
		setOpen(false);
		setClosing(true);
	}
	/** The panel's own transition has ended, which counts only for a close. */
	function transitionEnded() {
		if (closing) finishClose();
	}

	return { open, reveal, close, transitionEnded };
}
