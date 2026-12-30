import { RefreshCw } from "lucide-react";

/** Shown while a queued restore runs; the page signs in again once it is done. */
export function RestoreRunningNotice({ running }: { running: boolean }) {
	if (!running) return null;
	return (
		<p
			role="status"
			data-testid="restore-running"
			className="ui-notice ui-notice-info flex items-center gap-2 rounded-lg border border-neutral-200 bg-[#f6f8fc] px-4 py-3 text-sm text-neutral-700"
		>
			<RefreshCw className="h-4 w-4 animate-spin" />
			Restoring the backup. This can take a while for a large database. Mail that arrives meanwhile is kept and
			delivered when it is done; you will be asked to sign in again then.
		</p>
	);
}

/** Shown while the storage does not answer: the list comes from the database, everything else needs the files. */
export function StorageUnreachableNotice({ unreachable }: { unreachable: boolean | undefined }) {
	if (!unreachable) return null;
	return (
		<p
			role="status"
			data-testid="backups-storage-unreachable"
			className="ui-notice ui-notice-warning rounded-lg border border-[#f59e0b]/25 bg-[#f59e0b]/10 px-4 py-3 text-sm text-[#8a4b0a] dark:text-[#d4a35a]"
		>
			The file storage cannot be reached right now. The list below may be out of date, and backups cannot be made,
			downloaded or restored until it is back.
		</p>
	);
}
