import { flushSync } from "react-dom";

/** Where the open message starts on screen, and the pane it scrolls in. */
function placeOf(messageId: string): { pane: Element; top: number } | null {
	const message = document.querySelector(`[data-reader-scroll] article[data-message-id="${CSS.escape(messageId)}"]`);
	const pane = message?.closest("[data-reader-scroll]");
	return message && pane ? { pane, top: message.getBoundingClientRect().top } : null;
}

/**
 * Applies the server's answer over a conversation shown from the local copy with the open message held where it is:
 * messages the copy did not have yet may come in above it. Measures only here, never while a message is opened.
 */
export function replaceInPlace(messageId: string, apply: () => void): void {
	const before = placeOf(messageId);
	flushSync(apply);
	const after = before && placeOf(messageId);
	if (before && after && after.pane === before.pane) after.pane.scrollTop += after.top - before.top;
}
