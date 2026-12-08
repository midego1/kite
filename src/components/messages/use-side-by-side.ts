"use client";

import { useCallback, useEffect, useRef } from "react";
import { useGlassInbox } from "@/components/glass/use-glass-inbox";
import { saveInboxView, useInboxView } from "@/components/glass/use-inbox-view";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import type { LayoutInboxView } from "@/lib/preferences/layout-types";
import type { MessageFolderName } from "./types";

/**
 * Whether the glass mail view shows its mailboxes side by side, one lane each. Lanes are the All mailboxes view
 * (`useLanesShowAllMailboxes`), so choosing Side by side also chooses All mailboxes, and choosing one mailbox returns
 * to the list for it. A user folder belongs to one mailbox and is always a list.
 */
export function useSideBySide(config: MessageFolderName) {
	const glass = useGlassInbox();
	const [view] = useInboxView();
	const { setAllMailboxes } = useSelectedMailbox();
	const available = glass && !config.folderId;
	const active = available && view === "lanes";
	const choose = useCallback(
		(next: LayoutInboxView) => {
			if (next === "lanes") setAllMailboxes(true);
			saveInboxView(next);
		},
		[setAllMailboxes],
	);
	const toggle = useCallback(() => {
		if (available) choose(active ? "list" : "lanes");
	}, [active, available, choose]);
	return { available, active, choose, toggle };
}

/**
 * Keeps the lanes on All mailboxes: a browser that opens Side by side with one mailbox chosen (the account's layout
 * from another device, a link) moves to All mailboxes, and choosing one mailbox afterwards (the rail, the palette)
 * returns to the list.
 */
export function useLanesShowAllMailboxes() {
	const { allMailboxes, setAllMailboxes, mailboxes, isLoading } = useSelectedMailbox();
	const shown = useRef(false);
	useEffect(() => {
		if (isLoading || mailboxes.length < 2) return;
		if (!shown.current) {
			shown.current = true;
			if (!allMailboxes) setAllMailboxes(true);
			return;
		}
		if (!allMailboxes) saveInboxView("list");
	}, [allMailboxes, isLoading, mailboxes.length, setAllMailboxes]);
}
