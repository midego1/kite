"use client";

import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { TOAST_CORNER_CLASS } from "@/components/ui/toast-styles";

const STACK_ID = "kite-send-stack";

/**
 * The one corner column for the send bars and the composer's own notices. Several sends can be held at once, and each
 * keeps its Undo: the bars stand one above the other, and the other toasts above them all (`--kite-send-stack`,
 * toast-styles.ts), so no later notice hides a send that can still be taken back.
 */
function stackElement() {
	const found = document.getElementById(STACK_ID);
	if (found) return found;
	const element = document.createElement("div");
	element.id = STACK_ID;
	element.className = `${TOAST_CORNER_CLASS} pointer-events-none z-[60] flex flex-col items-end gap-2`;
	document.body.appendChild(element);
	new ResizeObserver(() => {
		const height = element.offsetHeight;
		document.documentElement.style.setProperty("--kite-send-stack", height ? `calc(${height}px + 0.5rem)` : "0px");
	}).observe(element);
	return element;
}

export function InSendStack({ children }: { children: ReactNode }) {
	if (typeof document === "undefined") return null;
	return createPortal(children, stackElement());
}
