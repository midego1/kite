"use client";

import { useEffect, useRef, useState } from "react";
import type { DockedSend } from "./undo-send-types";

/**
 * What a composer gives to `offerUndoSend` when it stays behind its bar (a docked reply): the store tells it how the
 * message ended, for as long as it is mounted. The bar itself is never the composer's, so it neither moves nor comes
 * back when the composer goes.
 */
export function useDockedSend(handlers: Omit<DockedSend, "mounted">): DockedSend {
	const latest = useRef(handlers);
	useEffect(() => {
		latest.current = handlers;
	});
	const [docked] = useState<DockedSend>(() => ({
		mounted: false,
		undone: (draftId, snapshot) => latest.current.undone(draftId, snapshot),
		over: (toast) => latest.current.over(toast),
	}));
	const own = useRef(docked);
	useEffect(() => {
		const current = own.current;
		current.mounted = true;
		return () => {
			current.mounted = false;
		};
	}, []);
	return docked;
}
