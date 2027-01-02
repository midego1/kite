"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderInput, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { requestConfirmation } from "@/components/ui/confirm-dialog-utils";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { keptFullBackupCopies } from "@/lib/backups/objects-utils";
import type { NamedMissingFile } from "@/lib/backups/objects-types";
import type { MessageKey } from "@/lib/i18n/i18n-types";
import { msg } from "@/lib/i18n/translator";
import { useT } from "@/lib/i18n/use-t";
import {
	copyLines,
	hasMissingFiles,
	keptLine,
	restoreLine,
	restoreWarning,
	type BackupLine,
} from "./objects-text-utils";
import type { BackupItem, BackupSettings } from "./types";
import {
	fetchMissingFiles,
	fetchObjectsEstimate,
	formatBackupSize,
	restoreBackupObjects,
	retryBackupObjects,
} from "./utils";

function copiesText(settings: BackupSettings, bytes: number | null): string {
	const copies = keptFullBackupCopies(settings);
	if (copies === null) return "Backups are kept until you delete them, so the space grows with every full backup.";
	const total = bytes === null ? "" : `, about ${formatBackupSize(bytes * copies)} in total`;
	return `Every full backup holds its own copy, nothing is shared between backups: with this schedule and retention about ${copies} ${copies === 1 ? "copy is" : "copies are"} kept at once${total}.`;
}

/**
 * The opt-in for full backups. The size is estimated only when asked for or while the switch is on, so opening the
 * Backups page never makes the database count every message.
 */
export function BackupObjectsSetting({
	settings,
	disabled,
	onCheckedChange,
}: {
	settings: BackupSettings;
	disabled: boolean;
	onCheckedChange: (checked: boolean) => void;
}) {
	const [requested, setRequested] = useState(false);
	const estimate = useQuery({
		queryKey: ["backups", "objects-estimate"],
		queryFn: fetchObjectsEstimate,
		enabled: requested || settings.includeObjects,
		staleTime: 5 * 60 * 1000,
	});
	let size: React.ReactNode;
	if (estimate.data)
		size = `About ${estimate.data.objects.toLocaleString()} files, ${formatBackupSize(estimate.data.bytes)} per backup. ${copiesText(settings, estimate.data.bytes)}`;
	else if (estimate.isError) size = "The size could not be estimated.";
	else if (estimate.isFetching) size = "Estimating the size...";
	else
		size = (
			<Button
				type="button"
				variant="ghost"
				className="h-auto p-0 text-sm font-medium text-neutral-900 underline underline-offset-2 hover:bg-transparent"
				onClick={() => setRequested(true)}
			>
				Estimate the size
			</Button>
		);
	return (
		<div className="grid gap-2 border-t border-neutral-200 pt-5">
			<div className="flex items-center justify-between gap-4">
				<Label htmlFor="include-objects-switch">Include mail files</Label>
				<Switch
					id="include-objects-switch"
					checked={settings.includeObjects}
					disabled={disabled}
					onCheckedChange={onCheckedChange}
				/>
			</div>
			<p className="text-sm text-neutral-500" data-testid="backup-objects-estimate">
				Also copies raw mail, attachments and large message bodies next to every backup, so a restore can bring them
				back. {size}
			</p>
		</div>
	);
}

const TONES: Record<BackupLine["tone"], string> = {
	neutral: "text-neutral-500",
	warning: "text-amber-700",
	error: "text-red-700",
};

/** What a full backup holds and misses, why it is still kept, and how its last restore of files went. */
export function BackupObjectsSummary({ backup }: { backup: BackupItem }) {
	useT();
	const lines = [...copyLines(backup), keptLine(backup), restoreLine(backup)].filter((line) => line !== null);
	return (
		<>
			{lines.map((line) => (
				<p key={line.text} className={`break-words text-xs ${TONES[line.tone]}`}>
					{line.text}
				</p>
			))}
			{hasMissingFiles(backup) && <MissingFilesButton backup={backup} />}
		</>
	);
}

const REASONS: Record<NamedMissingFile["why"], MessageKey> = {
	unreachable: msg("The file storage could not be reached"),
	failed: msg("Could not be read or copied"),
	gone: msg("Not in storage"),
	unknown: msg("Not found: gone, or out of reach at the time"),
	unverified: msg(
		"A copy was found in this backup, but Kite cannot tell whether it is right. A new backup can give a copy Kite can check, but not with every file storage.",
	),
	size: msg(
		"The copy in this backup has another size than the backup noted, so it was cut off or changed and Kite did not put it back. Restore the mail files of another backup that has this file.",
	),
};

function MissingFilesList({ title, files }: { title: string; files: NamedMissingFile[] }) {
	const t = useT();
	if (!files.length) return null;
	return (
		<section className="space-y-2">
			<h3 className="text-sm font-medium text-neutral-900">{title}</h3>
			<ul className="divide-y divide-neutral-200">
				{files.map((file) => (
					<li key={file.id} className="py-2">
						<p className="break-words text-sm text-neutral-900">{file.name}</p>
						<p className="text-xs text-neutral-500">{t(REASONS[file.why])}</p>
					</li>
				))}
			</ul>
		</section>
	);
}

/** Names some of the files, asked for only when the dialog opens. */
function MissingFilesButton({ backup }: { backup: BackupItem }) {
	const [open, setOpen] = useState(false);
	const files = useQuery({
		queryKey: [
			"backups",
			"missing-files",
			backup.id,
			backup.objectsFailed,
			backup.objectsMissing,
			backup.objectsRestore,
		],
		queryFn: () => fetchMissingFiles(backup.id),
		enabled: open,
	});
	const none = files.data && !files.data.copy.length && !files.data.restore.length;
	return (
		<>
			<Button
				type="button"
				variant="ghost"
				className="h-auto p-0 text-xs font-medium text-neutral-900 underline underline-offset-2 hover:bg-transparent"
				onClick={() => setOpen(true)}
			>
				Show missing files
			</Button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent data-area="admin" className="max-h-[calc(100vh-4rem)] overflow-y-auto">
					<DialogHeader>
						<DialogTitle>Missing mail files</DialogTitle>
						<DialogDescription>At most ten of each kind are listed.</DialogDescription>
					</DialogHeader>
					{files.isLoading && <p className="text-sm text-neutral-500">Loading...</p>}
					{files.isError && (
						<p role="alert" className="text-sm text-red-700">
							The missing files could not be loaded.
						</p>
					)}
					{none && <p className="text-sm text-neutral-500">Kite did not record which files these are.</p>}
					{files.data && (
						<div className="space-y-5">
							<MissingFilesList title="Not in this backup" files={files.data.copy} />
							<MissingFilesList title="Not back after the last restore" files={files.data.restore} />
						</div>
					)}
				</DialogContent>
			</Dialog>
		</>
	);
}

/** Asks before a restore, with what this backup cannot bring back first; the names are left out when they do not load. */
export async function confirmRestoreFrom(
	backup: BackupItem,
	options: { title: string; description: string; confirmLabel: string },
): Promise<boolean> {
	const files = hasMissingFiles(backup) ? await fetchMissingFiles(backup.id).catch(() => null) : null;
	const warning = restoreWarning(backup, files);
	return requestConfirmation({
		...options,
		description: warning ? `${warning}\n\n${options.description}` : options.description,
	});
}

export function RestoreObjectsButton({
	backup,
	disabled,
	onRestore,
}: {
	backup: BackupItem;
	disabled: boolean;
	onRestore: (id: string) => void;
}) {
	if (backup.objectsStatus !== "completed" && backup.objectsStatus !== "restoring" && !backup.objectsWaiting)
		return null;
	return (
		<Button
			size="sm"
			variant="ghost"
			title="Restore mail files"
			disabled={disabled || (backup.objectsStatus !== "completed" && !backup.objectsWaiting)}
			onClick={async () => {
				const confirmed = await confirmRestoreFrom(backup, {
					title: "Restore the mail files of this backup?",
					description:
						"Raw mail, attachments and message bodies that are missing from storage are copied back from this backup. Files that exist are left alone. Restore the database first if you are recovering this backup as a whole.",
					confirmLabel: "Restore files",
				});
				if (confirmed) onRestore(backup.id);
			}}
		>
			<FolderInput className="h-4 w-4" />
		</Button>
	);
}

/** Tries again after a failed copy, one that is short of files, or an old one that may be. */
export function RetryObjectsButton({
	backup,
	disabled,
	onRetry,
}: {
	backup: BackupItem;
	disabled: boolean;
	onRetry: (id: string) => void;
}) {
	const retryable =
		backup.objectsStatus === "failed" ||
		(backup.objectsStatus === "completed" &&
			(backup.completeness === "incomplete" || backup.completeness === "unknown"));
	if (!retryable) return null;
	return (
		<Button
			size="sm"
			variant="ghost"
			title="Retry copying mail files"
			disabled={disabled}
			onClick={() => onRetry(backup.id)}
		>
			<RefreshCw className="h-4 w-4" />
		</Button>
	);
}

/** Restore mail files and Retry copying, each refreshing the backup list when it was accepted. */
export function useBackupObjectsActions() {
	const queryClient = useQueryClient();
	const refresh = () => queryClient.invalidateQueries({ queryKey: ["backups"] });
	const restoreObjects = useMutation({ mutationFn: restoreBackupObjects, onSuccess: refresh });
	const retryObjects = useMutation({ mutationFn: retryBackupObjects, onSuccess: refresh });
	return { restoreObjects, retryObjects };
}
