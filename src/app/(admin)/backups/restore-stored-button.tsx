"use client";

import { RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { confirmRestoreFrom } from "./backup-objects";
import type { BackupItem } from "./types";

/** Restores a completed backup straight from storage, which works for backups too large to download and upload. */
export function RestoreStoredBackupButton({
	backup,
	disabled,
	half,
	onRestore,
}: {
	backup: BackupItem;
	disabled: boolean;
	/** The database is half restored: this backup is only taken when the safety backup is lost. */
	half: boolean;
	onRestore: (id: string) => void;
}) {
	return (
		<Button
			size="sm"
			variant="ghost"
			title="Restore this backup"
			disabled={disabled || backup.status !== "completed"}
			onClick={async () => {
				const confirmed = await confirmRestoreFrom(backup, {
					title: "Restore this backup?",
					description: half
						? "The last restore did not finish. This replaces what is left of the database records with this backup and may sign you out. What is left is not saved first, and there is no going back to it."
						: "This replaces all current database records with this backup and may sign you out. A backup of the current data is saved first, and the restore is rolled back if it fails.",
					confirmLabel: "Restore",
				});
				if (confirmed) onRestore(backup.id);
			}}
		>
			<RotateCcw className="h-4 w-4" />
		</Button>
	);
}
