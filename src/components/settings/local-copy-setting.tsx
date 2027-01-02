"use client";

import { useSyncExternalStore } from "react";
import { Switch } from "@/components/ui/switch";
import { SettingRow } from "@/components/ui/page";
import { isLocalCopyOn, setLocalCopy, subscribeToLocalCopySetting } from "@/lib/local-copy/local-copy";

const offOnServer = () => false;

/** Settings → Inbox: keep the last lists, counts, mailboxes and opened conversations in this browser (off by default). */
export function LocalCopySetting() {
	const enabled = useSyncExternalStore(subscribeToLocalCopySetting, isLocalCopyOn, offOnServer);

	return (
		<SettingRow
			label="Keep mail in this browser"
			description="Kite opens faster: your last message lists, counts and mailboxes, and the conversations you opened last with their full text, are kept in this browser's storage and shown at once, then refreshed from the server. Turning this off, signing out or switching account removes them. Leave it off on a computer you share. This applies to this browser."
			control={<Switch checked={enabled} onCheckedChange={setLocalCopy} aria-label="Keep mail in this browser" />}
		/>
	);
}
