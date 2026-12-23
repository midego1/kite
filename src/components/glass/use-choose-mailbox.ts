"use client";

import { usePathname, useRouter } from "next/navigation";
import { useSelectedMailbox, type MailboxOption } from "@/components/mailbox-provider";
import { useSidebar } from "@/components/sidebar-state";
import { mailboxFilterHref } from "./rail-utils";
import { showOneMailboxAsList } from "./use-inbox-view";

/**
 * Choosing a mailbox in the glass design (the tabs over the list, the drawer's list), or all of them with null: it
 * narrows what is listed and keeps the folder on screen (`mailboxFilterHref`).
 */
export function useChooseMailbox(): (mailbox: MailboxOption | null) => void {
	const { selectedMailbox, setSelectedMailbox, allMailboxes, setAllMailboxes } = useSelectedMailbox();
	const { setMobileOpen } = useSidebar();
	const router = useRouter();
	const pathname = usePathname();
	return (mailbox) => {
		// Choosing what is already chosen changes no route, so the drawer has to close itself.
		setMobileOpen(false);
		// Also for the mailbox already chosen (an account with one mailbox).
		if (mailbox) showOneMailboxAsList();
		const chosen = mailbox ? !allMailboxes && mailbox.id === selectedMailbox?.id : allMailboxes;
		// A user folder shows less than the mailbox, so the one already chosen leads out of it too.
		if (chosen && !pathname.startsWith("/folders/")) return;
		if (mailbox) setSelectedMailbox(mailbox);
		setAllMailboxes(!mailbox);
		router.push(mailboxFilterHref(pathname));
	};
}
