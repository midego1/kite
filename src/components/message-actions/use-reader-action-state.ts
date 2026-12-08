"use client";

import { useState } from "react";
import { useKeyChanged } from "@/hooks/use-synced-state";
import type { ReaderActionState } from "./reader-tools-types";

/**
 * The toolbar action in flight and the failure of the last one. The glass reader holds it itself: its actions move
 * between the toolbar and the phone's bottom bar with the window's width, and a move must neither lose a failure nor
 * enable a button whose request is still out.
 */
export function useReaderActionState(messageId?: string): ReaderActionState {
	const [pendingAction, setPendingAction] = useState<ReaderActionState["pendingAction"]>(null);
	const [error, setError] = useState<string | null>(null);
	if (useKeyChanged(messageId)) {
		setPendingAction(null);
		setError(null);
	}
	return { pendingAction, setPendingAction, error, setError };
}
