"use client";

import { useEffect, useState } from "react";
import { FOLDERS_CHANGED_EVENT } from "@/components/messages/use-mailbox-folders";
import type { CustomFolder } from "@/components/dashboard-nav-types";
import { useKeyChanged } from "@/hooks/use-synced-state";
import { authFetch } from "@/lib/auth/client";

/** The sidebar's list of the selected mailbox's own folders, and how a folder just made is added to it. */
export function useNavFolders(mailboxId: string | null, allMailboxes: boolean) {
	const [folders, setFolders] = useState<CustomFolder[]>([]);
	if (useKeyChanged(mailboxId) && !mailboxId) setFolders([]);

	useEffect(() => {
		if (!mailboxId) return;

		let cancelled = false;
		// Only the newest request may set the list, so a slow earlier reload cannot bring back a removed folder.
		let latest = 0;
		const params = new URLSearchParams({ mailboxId });
		const load = () => {
			const request = ++latest;
			const current = () => !cancelled && request === latest;
			return authFetch(`/api/folders?${params.toString()}`)
				.then((response) => response.json() as Promise<{ folders?: CustomFolder[] }>)
				.then((data) => {
					if (current()) setFolders(data.folders ?? []);
				})
				.catch(() => {
					if (current()) setFolders([]);
				});
		};
		void load();

		// Folders created or removed outside the sidebar (the assistant's chat actions) ask for a reload.
		const onFoldersChanged = () => void load();
		window.addEventListener(FOLDERS_CHANGED_EVENT, onFoldersChanged);
		return () => {
			cancelled = true;
			window.removeEventListener(FOLDERS_CHANGED_EVENT, onFoldersChanged);
		};
		// Leaving All mailboxes reloads them, as a folder may have been created elsewhere meanwhile.
	}, [mailboxId, allMailboxes]);

	function addFolder(folder: CustomFolder) {
		setFolders((items) => [...items, folder].sort((a, b) => a.name.localeCompare(b.name)));
		window.dispatchEvent(new Event(FOLDERS_CHANGED_EVENT));
	}

	return { folders, addFolder };
}
