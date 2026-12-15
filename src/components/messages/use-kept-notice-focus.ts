import { useId, useLayoutEffect, useRef, type FocusEvent } from "react";

/**
 * A notice that arrives later takes the lead and the box is drawn anew, which would drop a keyboard user on the page
 * body. When the focus was in the notice, this puts it on the new one's "Why?" (or its first button). Spread the
 * result on the notice's box.
 */
export function useKeptNoticeFocus(leading: string | undefined) {
	const id = useId();
	const inside = useRef(false);
	useLayoutEffect(() => {
		if (!inside.current || document.activeElement !== document.body) return;
		const box = document.getElementById(id);
		const next = box?.querySelector<HTMLElement>(".reader-notice-why") ?? box?.querySelector("button");
		next?.focus({ preventScroll: true });
	}, [id, leading]);
	return {
		id,
		onFocus: () => {
			inside.current = true;
		},
		onBlur: (event: FocusEvent<HTMLDivElement>) => {
			const { target, relatedTarget, currentTarget } = event;
			if (relatedTarget) inside.current = currentTarget.contains(relatedTarget);
			// With nowhere to go, the focus was either left behind (a click elsewhere) or its control was removed.
			else
				queueMicrotask(() => {
					if (target.isConnected) inside.current = false;
				});
		},
	};
}
