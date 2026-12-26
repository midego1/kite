import { authFetch } from "@/lib/auth/client";
import type { BackupMissingFiles, BackupObjectsRestoreResult } from "@/lib/backups/objects-types";
import { formatUserDate } from "@/lib/time/utils";
import type { BackupHealth } from "@/lib/backups/health-types";
import type { RestoreSummary } from "@/lib/backups/restore-job-types";
import type { BackupItem, BackupsResponse, BackupSettings } from "./types";
import { isolateDirection } from "@/lib/bidi-utils";

export const WEEKDAYS = [
	{ value: 0, label: "Sunday" },
	{ value: 1, label: "Monday" },
	{ value: 2, label: "Tuesday" },
	{ value: 3, label: "Wednesday" },
	{ value: 4, label: "Thursday" },
	{ value: 5, label: "Friday" },
	{ value: 6, label: "Saturday" },
];

const TRIGGER_LABELS: Record<BackupItem["trigger"], string> = {
	manual: "Manual",
	scheduled: "Scheduled",
	"pre-restore": "Automatic, before a restore",
	"pre-migration": "Automatic, before a database update",
};

export function getBackupTriggerLabel(trigger: BackupItem["trigger"]): string {
	return TRIGGER_LABELS[trigger] ?? trigger;
}

export async function fetchBackups(): Promise<BackupsResponse> {
	const response = await authFetch("/api/backups");
	const data = (await response.json()) as BackupsResponse & { error?: string };
	if (!response.ok) throw new Error(data.error ?? "Failed to load backups");
	return data;
}

export async function saveBackupSettings(settings: BackupSettings): Promise<void> {
	const response = await authFetch("/api/backups", {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(settings),
	});
	const data = (await response.json()) as { error?: string };
	if (!response.ok) throw new Error(data.error ?? "Failed to save backup settings");
}

export async function startBackup(): Promise<void> {
	const response = await authFetch("/api/backups", { method: "POST" });
	const data = (await response.json()) as { error?: string };
	if (!response.ok) throw new Error(data.error ?? "Failed to run backup");
}

/** About how many mail files, and bytes, a full backup copies now. */
export async function fetchObjectsEstimate(): Promise<{ objects: number; bytes: number }> {
	const response = await authFetch("/api/backups/objects");
	const data = (await response.json()) as { objects: number; bytes: number; error?: string };
	if (!response.ok) throw new Error(data.error ?? "Failed to estimate the mail files");
	return data;
}

/** Puts a full backup's mail files back; files that still exist are left alone. */
export async function restoreBackupObjects(id: string): Promise<void> {
	const response = await authFetch(`/api/backups/${id}/objects`, { method: "POST" });
	const data = (await response.json()) as { error?: string };
	if (!response.ok) throw new Error(data.error ?? "Failed to restore the mail files");
}

/** Some of the files a backup does not have, or its last restore did not bring back, by name. */
export async function fetchMissingFiles(id: string): Promise<BackupMissingFiles> {
	const response = await authFetch(`/api/backups/${encodeURIComponent(id)}/objects`, {
		signal: AbortSignal.timeout(10_000),
	});
	const data = (await response.json()) as BackupMissingFiles & { error?: string };
	if (!response.ok) throw new Error(data.error ?? "Failed to load the missing files");
	return data;
}

/** Copies the mail files of a backup again after the copy failed or missed files. */
export async function retryBackupObjects(id: string): Promise<void> {
	const response = await authFetch(`/api/backups/${id}/objects/retry`, { method: "POST" });
	const data = (await response.json()) as { error?: string };
	if (!response.ok) throw new Error(data.error ?? "Failed to retry copying the mail files");
}

/** The stored result of the last restore of a backup's mail files, or null. */
export function parseObjectsRestore(value: string | null): BackupObjectsRestoreResult | null {
	if (!value) return null;
	try {
		const result = JSON.parse(value) as BackupObjectsRestoreResult;
		return typeof result.restored === "number" ? result : null;
	} catch {
		return null;
	}
}

/** True while an export, a copy of mail files or a restore of them is still going, so the list keeps polling. */
export function isBackupBusy(backup: BackupItem): boolean {
	return (
		backup.status === "queued" ||
		backup.status === "running" ||
		(backup.objectsStatus === "pending" && backup.status === "completed") ||
		backup.objectsStatus === "copying" ||
		backup.objectsStatus === "restoring"
	);
}

export async function removeBackup(id: string): Promise<void> {
	const response = await authFetch(`/api/backups/${encodeURIComponent(id)}`, { method: "DELETE" });
	const data = (await response.json()) as { error?: string };
	if (!response.ok) throw new Error(data.error ?? "Failed to delete backup");
}

type RestoreStarted = { restoreId: string };

async function restoreResponse(response: Response): Promise<string> {
	const data = (await response.json()) as Partial<RestoreStarted> & { error?: string };
	if (!response.ok || !data.restoreId) throw new Error(data.error ?? "Failed to restore backup");
	return data.restoreId;
}

/**
 * Sends the file as the raw request body, which the server streams to storage instead of buffering, and returns
 * the id of the queued restore.
 */
export async function restoreBackup(file: File): Promise<string> {
	return restoreResponse(
		await authFetch("/api/backups/restore", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: file,
		}),
	);
}

/** Restores a completed backup from storage, without downloading and uploading it again. */
export async function restoreStoredBackup(id: string): Promise<string> {
	return restoreResponse(await authFetch(`/api/backups/${encodeURIComponent(id)}/restore`, { method: "POST" }));
}

/** Restores the safety backup of a restore that could not be rolled back. */
export async function recoverPreviousData(): Promise<string> {
	return restoreResponse(await authFetch("/api/backups/restore/recover", { method: "POST" }));
}

/** The latest restore, as the admin overview sees it. A restore replaces the sessions, so a 401 signs in again. */
export async function fetchRestoreSummary(): Promise<RestoreSummary | null> {
	const response = await authFetch("/api/backups/health", { cache: "no-store" });
	const data = (await response.json()) as Partial<BackupHealth> & { error?: string };
	if (!response.ok) throw new Error(data.error ?? "Failed to read the restore");
	return data.restore ?? null;
}

export async function downloadBackup(backup: BackupItem): Promise<void> {
	const response = await authFetch(`/api/backups/${encodeURIComponent(backup.id)}/download`);
	if (!response.ok) {
		const data = (await response.json()) as { error?: string };
		throw new Error(data.error ?? "Failed to download backup");
	}
	const blob = await response.blob();
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = backup.filename ?? `${backup.id}.sql`;
	document.body.appendChild(link);
	link.click();
	link.remove();
	URL.revokeObjectURL(url);
}

export function formatBackupDate(value: string | null): string {
	if (!value) return "-";
	return formatUserDate(value, {
		dateStyle: "medium",
		timeStyle: "short",
	});
}

export function formatBackupSize(value: number | null): string {
	if (value === null) return "-";
	if (value < 1024) return isolateDirection(`${value} B`);
	if (value < 1024 * 1024) return isolateDirection(`${(value / 1024).toFixed(1)} KB`);
	return isolateDirection(`${(value / (1024 * 1024)).toFixed(1)} MB`);
}

export function getStatusClass(status: BackupItem["status"]): string {
	if (status === "completed") return "border-green-200 bg-green-50 text-green-700";
	if (status === "failed") return "border-red-200 bg-red-50 text-red-700";
	if (status === "running") return "border-blue-200 bg-blue-50 text-blue-700";
	return "border-amber-200 bg-amber-50 text-amber-700";
}
